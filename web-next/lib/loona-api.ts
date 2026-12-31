export const LOONA_API_PREFIX = "/api/loona/v1";

export type LoonaDirection = "forward" | "backward" | "left" | "right";
export type LoonaAction = "stand" | "make-a-face" | "shy" | "raise-head" | "lower-head";
export type LoonaPoseAxis = "head" | "left-ear" | "right-ear";
export type LoonaRange = { min: number; max: number };
export type LoonaPhase = "idle" | "reading" | "connecting" | "active" | "dance-starting" | "dancing";
export type LoonaReservationPhase = "unavailable" | "available" | "other" | "reserving" | "reserved" | "releasing" | "lost";
export interface LoonaReservation {
  phase: LoonaReservationPhase;
  reason: string | null;
  generation: number;
  displaying?: boolean;
  program_running?: boolean;
}
export type LoonaOperationState = "queued" | "sent" | "confirmed" | "completed" | "cancelled" | "failed";

export interface LoonaOperation {
  id: string;
  action: string;
  state: LoonaOperationState;
  created_at: string;
  updated_at: string;
  detail: string | null;
}

export type LoonaPrivacyKey = "camera" | "microphone" | "voice_interaction" | "ai_draw";
export type LoonaDeviceSettings = Record<string, boolean | number | string>;

export interface LoonaReadings {
  battery_age_seconds?: number | null;
  battery: number | null;
  firmware: string | null;
  volume: number | null;
  brightness?: number | null;
  settings?: LoonaDeviceSettings | null;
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

export interface LoonaChargeCycle {
  id: string;
  phase: "releasing" | "waiting_for_dock" | "charging" | "recovering" | "completed" | "cancelled" | "failed";
  target_battery: number;
  battery: number | null;
  mode: number | null;
  detail: string;
  session_operation: string | null;
}
export function chargeCycleActive(cycle?: LoonaChargeCycle | null): boolean {
  return !!cycle && ["releasing", "waiting_for_dock", "charging", "recovering"].includes(cycle.phase);
}
export interface LoonaStatus {
  charge_cycle?: LoonaChargeCycle | null;
  camera_device_id?: string;
  movement_token?: string | null;
  phase: LoonaPhase;
  mode: number | null;
  posture: number | null;
  busy: boolean;
  readings: LoonaReadings | null;
  media: LoonaMediaStatus | null;
  media_stopping?: boolean;
  events: LoonaEvent[];
  drive_state: "unknown" | "moving" | "stop_sent";
  pose?: Record<LoonaPoseAxis, number> | null;
}

export interface LoonaCapabilities {
  blockly_display?: boolean;
  movements: LoonaDirection[];
  actions: { id: Exclude<LoonaAction, "stand">; label: string }[];
  pose?: Record<LoonaPoseAxis, LoonaRange & { home: number }>;
  brightness?: LoonaRange;
  privacy_switches?: LoonaPrivacyKey[];
  recharge_settings?: string[];
  recharge_limits?: Record<string, LoonaRange>;
  charging_cycle?: boolean;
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

const DISPLAY_FILE_LIMIT = 8 * 1024 * 1024;

export function displayUpload(file: File) {
  const name = file.name.toLowerCase();
  if (file.size === 0 || file.size > DISPLAY_FILE_LIMIT) return null;
  const contentType = /\.jpe?g$/.test(name) ? "image/jpeg" : name.endsWith(".mp4") ? "video/mp4" : null;
  return contentType ? { file, contentType } : null;
}

interface LoonaRequestOptions {
  upload?: NonNullable<ReturnType<typeof displayUpload>>;
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

export async function loonaRequest<T>(
  path: string,
  { method = "GET", body, signal, upload }: LoonaRequestOptions = {},
): Promise<T> {
  const timeout = AbortSignal.timeout(upload ? 15_000 : 4_500);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(LOONA_API_PREFIX + path, {
    method,
    cache: "no-store",
    credentials: "same-origin",
    signal: requestSignal,
    ...(upload ? { headers: { "Content-Type": upload.contentType }, body: upload.file }
      : body === undefined ? {}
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
