import { chargeCycleActive, type LoonaStatus } from "./loona-api";

export const MIN_DRIVE_BATTERY = 20;
const thresholds = { low: MIN_DRIVE_BATTERY, critical: 10 };
const CHARGING_MODE = 18000;

function percent(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

export function loonaBattery(status: LoonaStatus | null, connected: boolean) {
  const reading = status?.readings;
  const age = reading?.battery_age_seconds;
  const sample = percent(reading?.battery);
  const fresh = connected && sample !== null && typeof age === "number" && age >= 0 && age <= 30;

  // The cycle keeps the last confirmed value but has no independent sample timestamp.
  const cycle = status?.charge_cycle;
  const lastCharge = chargeCycleActive(cycle) ? percent(cycle?.battery) : null;
  const battery = sample ?? lastCharge;
  // The SDK can still report phase "charging" after the robot leaves the dock.
  const mode = status?.mode ?? reading?.mode ?? (cycle?.phase === "charging" ? cycle.mode : null);
  return {
    battery,
    batteryStatus: { stale: battery !== null && !fresh, charging: fresh && mode === CHARGING_MODE },
    batteryThresholds: thresholds,
  };
}
