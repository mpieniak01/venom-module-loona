import { useCallback, useEffect, useRef, useState } from "react";

import {
  LoonaHttpError,
  loonaRequest,
  type LoonaAction,
  type LoonaCapabilities,
  type LoonaDirection,
  type LoonaOperation,
  type LoonaStatus,
} from "./loona-api";

const HEARTBEAT_INTERVAL = 5_000;
const OPERATION_TIMEOUT = 15_000;
const SHOW_TIMEOUT = 120_000;
const PILOT_MODE = 1000;

type OwnedSession = { id: string; kind: "pilot" | "show" };
type Command = {
  path: string;
  body?: unknown;
  session?: OwnedSession["kind"];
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

function errorMessage(error: unknown) {
  if (error instanceof Error && error.name === "TimeoutError") {
    return "Panel Loony nie odpowiedział na czas.";
  }
  return error instanceof Error ? error.message : "Operacja Loony nie powiodła się.";
}

async function observeOperation(
  initial: LoonaOperation,
  signal: AbortSignal,
  onUpdate: (operation: LoonaOperation) => void,
  watchShow = false,
) {
  const started = Date.now();
  let current = initial;
  for (;;) {
    signal.throwIfAborted();
    onUpdate(current);
    if (current.state === "failed" || current.state === "cancelled") {
      throw new Error(current.detail ?? "Polecenie Loony nie powiodło się.");
    }
    if (current.state === "completed" || (current.state === "confirmed" && !watchShow)) {
      return;
    }
    const elapsed = Date.now() - started;
    if (current.state === "confirmed") {
      if (elapsed >= SHOW_TIMEOUT) return;
    } else if (elapsed >= OPERATION_TIMEOUT) {
      throw new Error("Loona nie potwierdziła operacji na czas.");
    }
    await delay(watchShow && current.state === "confirmed" ? 800 : 300, signal);
    current = await loonaRequest<LoonaOperation>(
      "/operations/" + encodeURIComponent(initial.id),
      { signal },
    );
  }
}

export function useLoona() {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [status, setStatus] = useState<LoonaStatus | null>(null);
  const [capabilities, setCapabilities] = useState<LoonaCapabilities | null>(null);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [ownsSession, setOwnsSession] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [commandError, setCommandError] = useState<string | null>(null);
  const [operation, setOperation] = useState<LoonaOperation | null>(null);

  const runtime = useRef<AbortController | null>(null);
  const configRef = useRef<boolean | null>(null);
  const statusRef = useRef<LoonaStatus | null>(null);
  const owner = useRef<OwnedSession | null>(null);
  const nextHeartbeat = useRef(0);
  const command = useRef<PendingCommand | null>(null);
  const stopping = useRef<AbortController | null>(null);

  const setOwner = useCallback((session: OwnedSession | null) => {
    owner.current = session;
    nextHeartbeat.current = 0;
    setOwnsSession(session !== null);
  }, []);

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
        statusRef.current = state;
        setStatus(state);
        setConnected(true);
        setPollError(null);
        // An older poll may finish after a POST claims a new session.
        if (currentOwner && owner.current === currentOwner) {
          if (!state || state.phase === "idle") {
            setOwner(null);
          } else if (!stopping.current && Date.now() >= nextHeartbeat.current) {
            nextHeartbeat.current = Date.now() + HEARTBEAT_INTERVAL;
            try {
              await loonaRequest<void>("/pilot/heartbeat", {
                method: "POST",
                body: { operation_id: currentOwner.id },
                signal,
              });
            } catch (error) {
              if (!signal.aborted && owner.current === currentOwner &&
                  error instanceof LoonaHttpError && error.status === 409) {
                setOwner(null);
              }
            }
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        statusRef.current = null;
        setStatus(null);
        setConnected(false);
        setPollError(errorMessage(error));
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
      clearTimeout(timer);
    };
  }, [setOwner]);

  const run = useCallback(async (spec: Command): Promise<boolean> => {
    const life = runtime.current;
    if (!life || life.signal.aborted || !configRef.current || command.current || stopping.current) {
      return false;
    }
    const abortObservation = new AbortController();
    const signal = AbortSignal.any([life.signal, abortObservation.signal]);
    const entry = {
      abortObservation,
      submission: loonaRequest<LoonaOperation>(spec.path, {
        method: "POST",
        body: spec.body,
        signal: life.signal,
      }),
    };
    command.current = entry;
    setBusy(true);
    setCommandError(null);
    let acquired: OwnedSession | null = null;
    try {
      const initial = await entry.submission;
      signal.throwIfAborted();
      if (spec.session) {
        acquired = { id: initial.id, kind: spec.session };
        setOwner(acquired);
      }
      await observeOperation(initial, signal, setOperation, spec.session === "show");
      return true;
    } catch (error) {
      if (!signal.aborted) {
        if (acquired && owner.current === acquired) setOwner(null);
        setCommandError(errorMessage(error));
      }
      return false;
    } finally {
      if (command.current === entry) {
        command.current = null;
        if (!life.signal.aborted && !stopping.current) setBusy(false);
      }
    }
  }, [setOwner]);

  const interrupt = useCallback(async (endSession: boolean): Promise<void> => {
    const life = runtime.current;
    if (!life || life.signal.aborted || !configRef.current || stopping.current) return;
    const previousOwner = owner.current;
    if (endSession && (!previousOwner || !statusRef.current || statusRef.current.phase === "idle")) return;
    stopping.current = life;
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
      if (endSession && owner.current !== previousOwner) return;
      const initial = await loonaRequest<LoonaOperation>(endSession ? "/pilot" : "/stop", {
        method: endSession ? "DELETE" : "POST",
        signal: life.signal,
      });
      await observeOperation(initial, life.signal, setOperation);
      if (endSession && owner.current === previousOwner) setOwner(null);
    } catch (error) {
      if (!life.signal.aborted) setCommandError(errorMessage(error));
    } finally {
      if (stopping.current === life) {
        stopping.current = null;
        if (!life.signal.aborted) setBusy(false);
      }
    }
  }, [setOwner]);

  const canDrive = useCallback(() =>
    owner.current?.kind === "pilot" &&
    statusRef.current?.phase === "active" &&
    statusRef.current.mode === PILOT_MODE &&
    !statusRef.current.busy,
  []);

  const readStatus = useCallback(async () => {
    const state = statusRef.current;
    if (state && (state.phase === "idle" || state.phase === "active") && !state.busy) {
      await run({ path: "/status/refresh" });
    }
  }, [run]);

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

  const show = useCallback(async (number: number, operatorReady: boolean) => {
    if (operatorReady && statusRef.current?.phase === "idle") {
      await run({ path: "/shows", body: { number, operator_ready: true }, session: "show" });
    }
  }, [run]);

  const addNote = useCallback(async (text: string) => {
    if (!text.trim() || text.trim().length > 280 || !statusRef.current) return false;
    return run({ path: "/notes", body: { text: text.trim() } });
  }, [run]);

  return {
    configured, status, capabilities, connected, loading, busy, ownsSession,
    error: commandError ?? pollError, operation,
    readStatus, openPilot, closePilot, move, action, show, stop, addNote,
  };
}
