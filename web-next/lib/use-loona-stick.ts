import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { LOONA_API_PREFIX, loonaRequest, type LoonaDirection } from "./loona-api";

export type CameraFrame = { media: string; frame: number; time: number };
type Grant = { token: string; state: "ready" | "moving" };
type Drive = { direction: LoonaDirection; speed: number; steer: number };
type Gesture = {
  media: string;
  drive: Drive;
  token: string;
  timer?: ReturnType<typeof setTimeout>;
  pending?: Promise<Grant>;
};

export function stickDrive(x: number, y: number): Drive | null {
  const magnitude = Math.hypot(x, y);
  if (!Number.isFinite(magnitude) || magnitude === 0) return null;
  const travel = Math.abs(y) >= Math.abs(x) * 0.6;
  return {
    direction: travel ? (y > 0 ? "forward" : "backward") : (x > 0 ? "right" : "left"),
    speed: Math.max(1, Math.round(40 * Math.min(magnitude, 1))),
    steer: travel ? Math.round(100 * x / magnitude) : 0,
  };
}

// A drive grant lasts at most 350 ms. Send only the most recent stick value,
// wait for its one-use grant, and never retry motion after a release or error.
export function useLoonaStick(allowed: boolean, media: string | undefined, generation: number | undefined) {
  const frame = useRef<CameraFrame | null>(null);
  const current = useRef<Gesture | null>(null);
  const needsCenter = useRef(false);
  const stopping = useRef(false);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<"releaseStick" | "stopFailed" | null>(null);
  const [localPeer, setLocalPeer] = useState<string>();
  const ready = Boolean(allowed && media && media === localPeer);

  const release = useCallback((fault = false, centered = false) => {
    const gesture = current.current;
    if (!gesture) return stopping.current;
    current.current = null;
    clearTimeout(gesture.timer);
    stopping.current = true;
    needsCenter.current = !centered;
    if (fault) setIssue("releaseStick");
    // STOP also has to survive a navigation or a React unmount. It invalidates
    // pending tokens server-side. Drain the old exchange before a new gesture.
    const stop = fetch(LOONA_API_PREFIX + "/stop", {
      method: "POST", cache: "no-store", mode: "same-origin", redirect: "error", keepalive: true,
      signal: AbortSignal.timeout(4500),
    }).then(response => {
      if (!response.ok) setIssue("stopFailed");
    }).catch(() => setIssue("stopFailed"));
    void Promise.allSettled([stop, gesture.pending]).then(() => {
      stopping.current = false;
      setBusy(false);
    });
    return true;
  }, []);

  const onFrame = useCallback((next: CameraFrame | null) => {
    if (next?.media !== frame.current?.media) {
      release();
      setLocalPeer(next?.media);
    }
    frame.current = next;
  }, [release]);

  useLayoutEffect(() => {
    if (!ready) return;
    const stop = () => { release(); };
    const visibility = () => { if (document.hidden) stop(); };
    window.addEventListener("blur", stop);
    window.addEventListener("pagehide", stop);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("blur", stop);
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("visibilitychange", visibility);
      stop();
    };
  }, [ready, media, generation, release]);

  const exchange = useCallback(async function send(gesture: Gesture) {
    if (gesture !== current.current) return;
    const sample = frame.current;
    const now = performance.now();
    if (!sample || sample.media !== gesture.media || now - sample.time >= 280 || document.hidden) {
      release(true);
      return;
    }
    const token = gesture.token;
    try {
      gesture.pending = loonaRequest<Grant>("/teleop", {
        method: "POST", signal: AbortSignal.timeout(270),
        body: {
          media: sample.media, frame: sample.frame, observation: "camera", operator_ready: true,
          token, ...(token ? { intent: "move", ...gesture.drive } : { intent: "neutral" }),
        },
      });
      const grant = await gesture.pending;
      if (current.current !== gesture) return;
      if (!grant.token || grant.state !== (token ? "moving" : "ready")) {
        release(true);
        return;
      }
      gesture.token = grant.token;
      gesture.timer = setTimeout(() => void send(gesture), token ? Math.max(0, 80 - (performance.now() - now)) : 0);
    } catch {
      if (current.current === gesture) release(true);
    }
  }, [release]);

  const onStick = useCallback((x: number, y: number) => {
    const drive = stickDrive(x, y);
    if (!drive) needsCenter.current = false;
    if (!drive || !ready || !media) {
      release(false, !drive);
      return;
    }
    if (stopping.current || needsCenter.current) return;
    const previous = current.current;
    if (previous) {
      if (previous.drive.direction !== drive.direction) release(true);
      else previous.drive = drive;
      return;
    }
    const gesture = { media, drive, token: "" };
    current.current = gesture;
    setIssue(null);
    setBusy(true);
    void exchange(gesture);
  }, [exchange, media, ready, release]);

  function stopDrive() {
    setIssue(null);
    return release();
  }

  return { onFrame, onStick, stopDrive, busy, ready, issue };
}
