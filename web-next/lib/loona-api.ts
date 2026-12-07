export const LOONA_API_PREFIX = "/api/loona/v1";

export type LoonaDirection = "forward" | "backward" | "left" | "right";
export type LoonaAction = "stand" | "make-a-face" | "shy" | "raise-head" | "lower-head";
export type LoonaPoseAxis = "head" | "left-ear" | "right-ear";
export type LoonaRange = { min: number; max: number };
export type LoonaPhase = "idle" | "reading" | "connecting" | "active" | "dance-starting" | "dancing";
export type LoonaOperationState = "queued" | "sent" | "confirmed" | "completed" | "cancelled" | "failed";

export interface LoonaOperation {
  id: string;
  action: string;
  state: LoonaOperationState;
  created_at: string;
  updated_at: string;
  detail: string | null;
}

export interface LoonaReadings {
  battery: number | null;
  firmware: string | null;
  volume: number | null;
  brightness?: number | null;
  mode: number | null;
  posture: number | null;
  time: string;
  age_seconds: number;
}

export interface LoonaMediaStatus {
  id: string;
  phase: "connecting" | "accepted" | "connected";
  frame_age_seconds: number | null;
}

export interface LoonaEvent {
  id: number;
  time: string;
  message: string;
}

export interface LoonaStatus {
  phase: LoonaPhase;
  mode: number | null;
  posture: number | null;
  busy: boolean;
  readings: LoonaReadings | null;
  media: LoonaMediaStatus | null;
  events: LoonaEvent[];
  drive_state: "unknown" | "moving" | "stop_sent";
  pose?: Record<LoonaPoseAxis, number> | null;
}

export interface LoonaCapabilities {
  movements: LoonaDirection[];
  actions: { id: Exclude<LoonaAction, "stand">; label: string }[];
  pose?: Record<LoonaPoseAxis, LoonaRange & { home: number }>;
  brightness?: LoonaRange;
  shows: number[];
  media: { video: boolean; listen: boolean; talk: boolean };
}

export class LoonaHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly reasonCode?: string,
  ) {
    super(message);
    this.name = "LoonaHttpError";
  }
}

interface LoonaRequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

export async function loonaRequest<T>(
  path: string,
  { method = "GET", body, signal }: LoonaRequestOptions = {},
): Promise<T> {
  const timeout = AbortSignal.timeout(4500);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(LOONA_API_PREFIX + path, {
    method,
    cache: "no-store",
    credentials: "same-origin",
    signal: requestSignal,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const result = response.status === 204 ? undefined : await response.json().catch(() => undefined);
  requestSignal.throwIfAborted();
  if (!response.ok) {
    const detail = result?.detail;
    const message = typeof detail === "string" ? detail : result?.title;
    const reasonCode = typeof detail?.reason_code === "string" ? detail.reason_code : undefined;
    throw new LoonaHttpError(
      typeof message === "string" && message ? message : `Loona API: HTTP ${response.status}`,
      response.status,
      reasonCode,
    );
  }
  if (response.status !== 204 && result === undefined) {
    throw new LoonaHttpError("Loona API: nieprawidłowa odpowiedź.", response.status);
  }
  return result as T;
}
