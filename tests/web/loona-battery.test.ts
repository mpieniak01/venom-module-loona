import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fireEvent, render } from "@testing-library/react";
import { createElement } from "react";

import type { LoonaChargeCycle, LoonaStatus } from "../../web-next/lib/loona-api";
import { loonaBattery, MIN_DRIVE_BATTERY } from "../../web-next/lib/loona-battery";

function status(battery: number | null, age: number | null, mode: number | null = null): LoonaStatus {
  return {
    phase: "idle", mode: null, posture: null, busy: false, drive_state: "unknown", media: null, events: [],
    readings: {
      battery, battery_age_seconds: age, mode, age_seconds: 0, firmware: null,
      volume: null, posture: null, time: "2026-12-30T12:00:00Z",
    },
  };
}

const charging: LoonaChargeCycle = {
  id: "cycle", phase: "charging", battery: 62, target_battery: 80, mode: 18000,
  detail: "", session_operation: null,
};

test("the joystick minimum is inclusive and the battery has an independent 30-second clock", () => {
  assert.equal(MIN_DRIVE_BATTERY, 20);
  assert.deepEqual(loonaBattery(status(20, 30), true), {
    battery: 20, batteryStatus: { charging: false, stale: false }, batteryThresholds: { low: 20, critical: 10 },
  });
  assert.equal(loonaBattery(status(0, 0), true).battery, 0);
  for (const age of [null, -1, 30.01, NaN, Infinity]) {
    const power = loonaBattery(status(62, age, 18000), true);
    assert.equal(power.battery, 62);
    assert.deepEqual(power.batteryStatus, { charging: false, stale: true });
  }
  assert.deepEqual(loonaBattery(status(30, 0, 18000), false).batteryStatus, { charging: false, stale: true });
});

test("missing and invalid levels are never reported as a reading", () => {
  assert.equal(loonaBattery(null, false).battery, null);
  for (const battery of [null, -1, 101, Infinity, NaN]) {
    const power = loonaBattery(status(battery, 0, 18000), true);
    assert.equal(power.battery, null);
    assert.deepEqual(power.batteryStatus, { stale: false, charging: false });
  }
});

test("charging requires current mode confirmation even when a cycle is running", () => {
  const reading = status(64, 3, 18000);
  assert.equal(loonaBattery(reading, true).batteryStatus.charging, true);
  const docked = loonaBattery({ ...reading, charge_cycle: charging }, true);
  assert.equal(docked.battery, 64);
  assert.equal(docked.batteryStatus.charging, true);
  const departed = { ...status(81, 2, 3000), charge_cycle: charging };
  assert.equal(loonaBattery(departed, true).batteryStatus.charging, false);
  const partial = { ...status(64, 3), charge_cycle: charging };
  assert.equal(loonaBattery(partial, true).batteryStatus.charging, false);
  for (const phase of ["waiting_for_dock", "releasing", "recovering"] as const) {
    const transition = { ...status(64, 1), charge_cycle: { ...charging, phase } };
    assert.equal(loonaBattery(transition, true).batteryStatus.charging, false);
  }
});

test("a cycle without timestamped readings is a stale fallback and expires with the cycle", () => {
  const fallback = { ...status(null, null), charge_cycle: charging };
  const power = loonaBattery(fallback, true);
  assert.equal(power.battery, 62);
  assert.deepEqual(power.batteryStatus, { stale: true, charging: false });
  const lastSample = loonaBattery({ ...status(71, 31, 18000), charge_cycle: charging }, true);
  assert.equal(lastSample.battery, 71);
  assert.deepEqual(lastSample.batteryStatus, { stale: true, charging: false });
  const completed = { ...charging, phase: "completed" as const };
  assert.equal(loonaBattery({ ...fallback, charge_cycle: completed }, true).battery, null);
});

test("the native fullscreen target includes the camera battery overlay", async () => {
  const styles = registerHooks({
    load(url, context, next) {
      if (url.endsWith(".module.css")) return { format: "module", shortCircuit: true, source: "export default {}" };
      return next(url, context);
    },
  });
  const { LoonaMedia } = await import("../../web-next/components/loona-media").finally(() => styles.deregister());
  const view = render(createElement(LoonaMedia, {
    active: false, language: "pl", displaying: false, resumePreview: 0, previewRecoveryPending: false,
    batteryOverlay: createElement("span", { "data-battery-state": "low" }, "20%"),
  }));
  try {
    const frame = view.container.querySelector("video")?.parentElement;
    assert.ok(frame);
    let fullscreen = false;
    frame.requestFullscreen = async () => { fullscreen = true; };
    fireEvent.click(view.getByRole("button", { name: "Pełny ekran" }));
    assert.equal(fullscreen, true);
    assert.equal(frame.querySelector("[data-battery-state]")?.textContent, "20%");
  } finally {
    view.unmount();
  }
});
