import { useCallback, useEffect, useRef, useState } from "react";

import {
  LoonaHttpError,
  displayUpload,
  loonaRequest,
  type LoonaAction,
  type LoonaCapabilities,
  type LoonaDirection,
  type LoonaOperation,
  type LoonaPoseAxis,
  type LoonaStatus,
} from "./loona-api";
import { loonaLabels, type LoonaLabels } from "./loona-labels";

const HEARTBEAT_INTERVAL = 5_000;
const OWNERSHIP_TTL = 2 * HEARTBEAT_INTERVAL;
const OPERATION_TIMEOUT = 15_000;
const SHOW_TIMEOUT = 120_000;
const DISPLAY_TIMEOUT = 55_000;
const PILOT_MODE = 1000;

type OwnedSession = { id: string; kind: "pilot" | "show" };
type Command = {
  path: string;
  body?: unknown;
  session?: OwnedSession["kind"];
  upload?: NonNullable<ReturnType<typeof displayUpload>>;
};
type PendingCommand = {
  abortObservation: AbortController;
  submission: Promise<LoonaOperation>;
};

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function errorMessage(error: unknown, labels: LoonaLabels) {
  if (error instanceof LoonaHttpError) {
    switch (error.reasonCode) {
      case "LOONA_ORIGIN_DENIED": return labels.originDenied;
      case "LOONA_ENVIRONMENT_READ_ONLY": return labels.readOnly;
      case "LOONA_MODULE_NOT_STARTED": return labels.moduleNotStarted;
      case "LOONA_DEVICE_NOT_CONFIGURED": return labels.deviceNotConfigured;
    }
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return "Panel Loony nie odpowiedział na czas.";
  }
  return error instanceof Error ? error.message : "Operacja Loony nie powiodła się.";
}

async function observeOperation(
  initial: LoonaOperation,
  signal: AbortSignal,
  onUpdate: (operation: LoonaOperation) => void,
  completion: "acceptance" | "show" | "display" = "acceptance",
) {
  const started = Date.now();
  let current = initial;
  for (;;) {
    signal.throwIfAborted();
    onUpdate(current);
    if (current.state === "failed" || current.state === "cancelled") {
      throw new Error(current.detail ?? "Polecenie Loony nie powiodło się.");
    }
    if (current.state === "completed" || (current.state === "confirmed" && completion === "acceptance")) {
      return;
    }
    const elapsed = Date.now() - started;
    if (completion === "show" && current.state === "confirmed") {
      if (elapsed >= SHOW_TIMEOUT) return;
    } else if (elapsed >= (completion === "display" ? DISPLAY_TIMEOUT : OPERATION_TIMEOUT)) {
      throw new Error("Loona nie potwierdziła operacji na czas.");
    }
    await delay(current.state === "confirmed" ? 800 : 300, signal);
    current = await loonaRequest<LoonaOperation>(
      "/operations/" + encodeURIComponent(initial.id),
      { signal },
    );
  }
}

export function useLoona(labels: LoonaLabels = loonaLabels.pl) {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [status, setStatus] = useState<LoonaStatus | null>(null);
  const [capabilities, setCapabilities] = useState<LoonaCapabilities | null>(null);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [sessionState, setSessionState] = useState<"none" | "checking" | "verified">("none");
  const [pollError, setPollError] = useState<unknown>(null);
  const [commandError, setCommandError] = useState<unknown>(null);
  const [operation, setOperation] = useState<LoonaOperation | null>(null);
  const [displaying, setDisplaying] = useState(false);
  const [resumePreview, setResumePreview] = useState(0);
  const [previewRecoveryPending, setPreviewRecoveryPending] = useState(false);

  const runtime = useRef<AbortController | null>(null);
  const configRef = useRef<boolean | null>(null);
  const statusRef = useRef<LoonaStatus | null>(null);
  const owner = useRef<OwnedSession | null>(null);
  const verifiedOwner = useRef<OwnedSession | null>(null);
  const verifiedUntil = useRef(0);
  const nextHeartbeat = useRef(0);
  const command = useRef<PendingCommand | null>(null);
  const stopping = useRef<AbortController | null>(null);
  const previewOwner = useRef<OwnedSession | null>(null);

  const clearPreviewRecovery = useCallback(() => {
    previewOwner.current = null;
    setPreviewRecoveryPending(false);
  }, []);

  const setVerified = useCallback((verified: boolean) => {
    verifiedOwner.current = verified ? owner.current : null;
    verifiedUntil.current = verifiedOwner.current ? Date.now() + OWNERSHIP_TTL : 0;
    setSessionState(verifiedOwner.current ? "verified" : owner.current ? "checking" : "none");
  }, []);

  const isVerified = useCallback((session: OwnedSession | null) =>
    session !== null && verifiedOwner.current === session && Date.now() < verifiedUntil.current,
  []);

  const setOwner = useCallback((session: OwnedSession | null) => {
    owner.current = session;
    clearPreviewRecovery();
    nextHeartbeat.current = 0;
    setVerified(false);
  }, [clearPreviewRecovery, setVerified]);

  const restorePreview = useCallback((state: LoonaStatus | null) => {
    const session = previewOwner.current;
    if (!session || owner.current !== session || stopping.current || !isVerified(session) ||
        state?.phase !== "active" || state.mode !== PILOT_MODE || state.busy) return;
    if (!state.media) setResumePreview(value => value + 1);
    clearPreviewRecovery();
  }, [clearPreviewRecovery, isVerified]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    runtime.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    let metadataAt = 0;

    async function poll() {
      const currentOwner = owner.current;
      try {
        if (Date.now() >= metadataAt) {
          const [configuration, supported] = await Promise.all([
            loonaRequest<{ configured: boolean }>("/configuration", { signal }),
            loonaRequest<LoonaCapabilities>("/capabilities", { signal }),
          ]);
          signal.throwIfAborted();
          configRef.current = configuration.configured;
          setConfigured(configuration.configured);
          setCapabilities(supported);
          metadataAt = Date.now() + 10_000;
        }
        const state = configRef.current
          ? await loonaRequest<LoonaStatus>("/status", { signal })
          : null;
        signal.throwIfAborted();
        // A suspended tab can miss heartbeats without observing any network error.
        if (verifiedOwner.current && !isVerified(verifiedOwner.current)) setVerified(false);
        statusRef.current = state;
        setStatus(state);
        setConnected(true);
        setPollError(null);
        // An older poll may finish after a POST claims a new session.
        if (currentOwner && owner.current === currentOwner) {
          if (!state || state.phase === "idle") {
            setOwner(null);
          } else if (!stopping.current &&
                     (!isVerified(currentOwner) || Date.now() >= nextHeartbeat.current)) {
            nextHeartbeat.current = Date.now() + HEARTBEAT_INTERVAL;
            try {
              await loonaRequest<void>("/pilot/heartbeat", {
                method: "POST",
                body: { operation_id: currentOwner.id },
                signal,
              });
              if (!signal.aborted && owner.current === currentOwner) setVerified(true);
            } catch (error) {
              if (!signal.aborted && owner.current === currentOwner) {
                if (error instanceof LoonaHttpError && error.status === 409) setOwner(null);
                else setVerified(false);
              }
            }
          }
        }
        if (!signal.aborted && owner.current === currentOwner) restorePreview(state);
      } catch (error) {
        if (signal.aborted) return;
        statusRef.current = null;
        setStatus(null);
        setConnected(false);
        setVerified(false);
        setPollError(error);
        metadataAt = 0;
      } finally {
        if (!signal.aborted) {
          setLoading(false);
          const phase = statusRef.current?.phase;
          timer = setTimeout(() => void poll(), !phase || phase === "idle" ? 1_200 : 550);
        }
      }
    }

    void poll();
    return () => {
      controller.abort();
      runtime.current = null;
      command.current = null;
      stopping.current = null;
      owner.current = null;
      verifiedOwner.current = null;
      clearTimeout(timer);
    };
  }, [isVerified, restorePreview, setOwner, setVerified]);

  const run = useCallback(async (spec: Command): Promise<boolean> => {
    const life = runtime.current;
    if (!life || life.signal.aborted || !configRef.current || command.current || stopping.current) {
      return false;
    }
    const displayOwner = spec.upload ? owner.current : null;
    const abortObservation = new AbortController();
    const signal = AbortSignal.any([life.signal, abortObservation.signal]);
    const entry = {
      abortObservation,
      submission: loonaRequest<LoonaOperation>(spec.path, {
        method: "POST",
        body: spec.body,
        upload: spec.upload,
        signal: life.signal,
      }),
    };
    command.current = entry;
    setBusy(true);
    setCommandError(null);
    if (spec.upload) setDisplaying(true);
    let displayFinished = false;
    let acquired: OwnedSession | null = null;
    try {
      const initial = await entry.submission;
      life.signal.throwIfAborted();
      // STOP cancels observation, but the earlier POST can still have opened a session.
      if (spec.session && initial.state !== "failed" && initial.state !== "cancelled" &&
          !(spec.session === "show" && initial.state === "completed")) {
        acquired = { id: initial.id, kind: spec.session };
        setOwner(acquired);
      }
      signal.throwIfAborted();
      await observeOperation(initial, signal, (update) => {
        setOperation(update);
        if (spec.upload && ["completed", "failed", "cancelled"].includes(update.state)) {
          displayFinished = true;
        }
        if (acquired && owner.current === acquired &&
            (update.state === "failed" || update.state === "cancelled" ||
             (acquired.kind === "show" && update.state === "completed"))) {
          setOwner(null);
        }
      }, spec.upload ? "display" : spec.session === "show" ? "show" : "acceptance");
      return true;
    } catch (error) {
      if (!signal.aborted) {
        if (acquired && owner.current === acquired) setVerified(false);
        setCommandError(error);
      }
      return false;
    } finally {
      if (displayFinished && displayOwner && !signal.aborted && owner.current === displayOwner) {
        previewOwner.current = displayOwner;
        setPreviewRecoveryPending(true);
        try {
          const state = await loonaRequest<LoonaStatus>("/status", { signal });
          if (!signal.aborted && owner.current === displayOwner) {
            statusRef.current = state;
            setStatus(state);
            restorePreview(state);
          }
        } catch (error) {
          if (!signal.aborted) setPollError(error);
        }
      }
      if (spec.upload && !life.signal.aborted) setDisplaying(false);
      if (command.current === entry) {
        command.current = null;
        if (!life.signal.aborted && !stopping.current) setBusy(false);
      }
    }
  }, [restorePreview, setOwner, setVerified]);

  const interrupt = useCallback(async (endSession: boolean): Promise<void> => {
    const life = runtime.current;
    if (!life || life.signal.aborted || !configRef.current || stopping.current) return;
    const previousOwner = owner.current;
    if (endSession && (!isVerified(previousOwner) || !statusRef.current || statusRef.current.phase === "idle")) return;
    stopping.current = life;
    clearPreviewRecovery();
    setBusy(true);
    setCommandError(null);
    const prior = command.current;
    prior?.abortObservation.abort();
    command.current = null;
    try {
      // Finish the earlier HTTP submission before STOP so its command cannot arrive later.
      // Polling for the earlier operation result was already cancelled.
      if (prior) await prior.submission.catch(() => undefined);
      life.signal.throwIfAborted();
      if (endSession && (owner.current !== previousOwner || !isVerified(previousOwner))) return;
      const initial = await loonaRequest<LoonaOperation>(endSession ? "/pilot" : "/stop", {
        method: endSession ? "DELETE" : "POST",
        signal: life.signal,
      });
      await observeOperation(initial, life.signal, setOperation);
      if (endSession && owner.current === previousOwner) setOwner(null);
    } catch (error) {
      if (!life.signal.aborted) setCommandError(error);
    } finally {
      if (stopping.current === life) {
        stopping.current = null;
        if (!life.signal.aborted) setBusy(false);
      }
    }
  }, [clearPreviewRecovery, isVerified, setOwner]);

  const canDrive = useCallback(() =>
    owner.current?.kind === "pilot" && isVerified(owner.current) &&
    statusRef.current?.phase === "active" &&
    statusRef.current.mode === PILOT_MODE &&
    !statusRef.current.busy,
  [isVerified]);

  const readStatus = useCallback(async () => {
    const state = statusRef.current;
    if (state && !state.busy && (state.phase === "idle" || canDrive())) {
      await run({ path: "/status/refresh" });
    }
  }, [canDrive, run]);

  const openPilot = useCallback(async () => {
    if (statusRef.current?.phase === "idle") {
      await run({ path: "/pilot", session: "pilot" });
    }
  }, [run]);

  const closePilot = useCallback(() => interrupt(true), [interrupt]);
  const stop = useCallback(() => interrupt(false), [interrupt]);

  const move = useCallback(async (direction: LoonaDirection, operatorReady: boolean) => {
    if (operatorReady && canDrive() && statusRef.current?.posture !== 40000) {
      await run({ path: "/movements", body: { direction, operator_ready: true } });
    }
  }, [canDrive, run]);

  const action = useCallback(async (name: LoonaAction, operatorReady: boolean) => {
    const folded = statusRef.current?.posture === 40000;
    if (operatorReady && canDrive() && (name === "stand") === folded) {
      await run({ path: "/actions", body: { action: name, operator_ready: true } });
    }
  }, [canDrive, run]);

  const setPose = useCallback(async (axis: LoonaPoseAxis, position: number, operatorReady: boolean) => {
    if (operatorReady && canDrive() && statusRef.current?.posture !== 40000) {
      return run({ path: "/pose", body: { axis, position, operator_ready: true } });
    }
    return false;
  }, [canDrive, run]);

  const setBrightness = useCallback(async (level: number) => {
    if (canDrive()) return run({ path: "/brightness", body: { level } });
    return false;
  }, [canDrive, run]);

  const showFile = useCallback((file: File) => {
    const upload = displayUpload(file);
    if (!upload || !canDrive()) return Promise.resolve(false);
    return run({ path: "/blockly/display", upload });
  }, [canDrive, run]);

  const show = useCallback(async (number: number, operatorReady: boolean) => {
    if (operatorReady && statusRef.current?.phase === "idle") {
      await run({ path: "/shows", body: { number, operator_ready: true }, session: "show" });
    }
  }, [run]);

  const addNote = useCallback(async (text: string) => {
    if (!text.trim() || text.trim().length > 280 || !statusRef.current) return false;
    return run({ path: "/notes", body: { text: text.trim() } });
  }, [run]);

  const error = commandError ?? pollError;
  return {
    configured, status, capabilities, connected, loading, busy, displaying, previewRecoveryPending, resumePreview,
    ownsSession: sessionState === "verified", checkingSession: sessionState === "checking",
    error: error == null ? null : errorMessage(error, labels), operation,
    readStatus, openPilot, closePilot, move, action, setPose, setBrightness, show, showFile, stop, addNote,
  };
}
