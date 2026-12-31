import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";

import { DirectionPad } from "../../web-next/components/direction-pad";
import { LoonaProgramming } from "../../web-next/components/loona-programming";
import { LoonaSettings } from "../../web-next/components/loona-settings";

import {
  LOONA_API_PREFIX,
  type LoonaOperation,
  type LoonaReservationPhase,
  type LoonaStatus,
} from "../../web-next/lib/loona-api";
import { loonaLabels } from "../../web-next/lib/loona-labels";
import { useLoona } from "../../web-next/lib/use-loona";

const now = "2026-12-07T10:00:00Z";
const idle: LoonaStatus = {
  phase: "idle",
  mode: null,
  posture: null,
  busy: false,
  readings: null,
  media: null,
  events: [],
  drive_state: "unknown",
};
const active: LoonaStatus = { ...idle, phase: "active", mode: 1000, posture: 50000, movement_token: "t".repeat(36) };
const reservation = (phase: LoonaReservationPhase) => ({ phase, generation: 1, reason: null });
const operation = (id: string, state: LoonaOperation["state"]): LoonaOperation => ({
  id,
  action: id,
  state,
  created_at: now,
  updated_at: now,
  detail: null,
});
const capabilities = {
  movements: ["forward", "backward", "left", "right"],
  actions: [],
  shows: [101],
  media: { video: true, listen: true, talk: true },
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

type Route = (path: string, method: string, init?: RequestInit) => Response | Promise<Response> | undefined;
afterEach(cleanup);

function mockTransport(context: TestContext, route: Route) {
  const calls: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    assert.ok(input.startsWith(LOONA_API_PREFIX));
    const path = input.slice(LOONA_API_PREFIX.length);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    if (path === "/configuration") return json({ configured: true });
    if (path === "/capabilities") return json(capabilities);
    const result = route(path, method, init);
    if (result) return result;
    if (path === "/pilot/heartbeat") return new Response(null, { status: 204 });
    if (path === "/reservation" && method === "GET") return json(reservation("available"));
    assert.fail(`Unexpected request ${method} ${path}`);
  });
  return calls;
}

test("initial observation stays passive and drops a cached status when the connection is lost", async (context) => {
  let offline = false;
  const calls = mockTransport(context, (path) => {
    if (path !== "/status") return;
    if (offline) return Promise.reject(new TypeError("disconnected"));
    return json(active);
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.status?.phase, "active"));
  assert.equal(view.result.current.connected, true);
  assert.equal(view.result.current.ownsSession, false);
  await act(() => view.result.current.move("forward"));
  assert.ok(calls.every((call) => call.startsWith("GET ")));
  offline = true;
  await waitFor(() => assert.equal(view.result.current.connected, false), { timeout: 1_800 });
  assert.equal(view.result.current.status, null);
  view.unmount();
});

test("pose and brightness use the owned pilot session", async (context) => {
  let state = idle;
  const settings: [string, unknown][] = [];
  mockTransport(context, (path, method, init) => {
    if (path === "/status") return json(state);
    if (path === "/reservation" && method === "GET") return json(reservation(state.phase === "idle" ? "available" : "reserved"));
    if (path === "/reservation" && method === "POST") {
      state = active;
      return json(reservation("reserved"), 202);
    }
    if (path === "/pose" || path === "/brightness") {
      settings.push([path, JSON.parse(String(init?.body))]);
      return json(operation(path, path === "/pose" ? "completed" : "confirmed"), 202);
    }
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  await act(async () => assert.equal(await view.result.current.setPose("head", 700), false));
  await act(async () => assert.equal(await view.result.current.setBrightness(46), false));
  await act(() => view.result.current.openPilot());
  await waitFor(() => assert.equal(view.result.current.status?.phase, "active"), { timeout: 1_800 });
  await waitFor(() => assert.equal(view.result.current.ownsSession, true), { timeout: 1_800 });
  await act(async () => assert.equal(await view.result.current.setPose("right-ear", 1800), true));
  await act(async () => assert.equal(await view.result.current.setBrightness(46), true));
  assert.deepEqual(settings, [
    ["/pose", { axis: "right-ear", position: 1800, operator_ready: true }],
    ["/brightness", { level: 46 }],
  ]);
  view.unmount();
});

test("STOP does not wait for a pending movement response", async (context) => {
  let state = idle;
  let acceptMove!: (response: Response) => void;
  const submission = new Promise<Response>((resolve) => { acceptMove = resolve; });
  const calls = mockTransport(context, (path, method, init) => {
    if (path === "/status") return json(state);
    if (path === "/reservation" && method === "GET") return json(reservation(state.phase === "idle" ? "available" : "reserved"));
    if (path === "/reservation" && method === "POST") {
      state = active;
      return json(reservation("reserved"), 202);
    }
    if (path === "/movements") {
      assert.deepEqual(JSON.parse(String(init?.body)), {
        direction: "forward", operator_ready: true, movement_token: active.movement_token,
      });
      return submission;
    }
    if (path === "/stop") return json(operation("stop", "completed"), 202);
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  await act(() => view.result.current.openPilot());
  await waitFor(() => assert.equal(view.result.current.status?.phase, "active"), { timeout: 1_800 });
  await waitFor(() => assert.equal(view.result.current.ownsSession, true), { timeout: 1_800 });
  let move!: Promise<void>;
  let stop!: Promise<void>;
  act(() => {
    move = view.result.current.move("forward");
    stop = view.result.current.stop();
  });
  assert.equal(calls.filter((call) => call === "POST /movements").length, 1);
  assert.ok(calls.includes("POST /stop"));
  await act(async () => {
    acceptMove(json(operation("move", "sent"), 202));
    await Promise.all([move, stop]);
  });
  assert.equal(calls.filter(call => call === "POST /stop").length, 1);
  assert.ok(!calls.includes("GET /operations/move"));
  assert.equal(view.result.current.operation?.id, "stop");
  assert.equal(view.result.current.busy, false);
  view.unmount();
});

test("a failed note submission reports failure so the UI can preserve the draft", async (context) => {
  mockTransport(context, (path) => {
    if (path === "/status") return json(idle);
    if (path === "/notes") return json({ detail: "Not available" }, 409);
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  await act(async () => assert.equal(await view.result.current.addNote("obserwacja"), false));
  assert.equal(view.result.current.error, "Not available");
  view.unmount();
});

test("a confirmed show keeps its own heartbeat until the show completes", async (context) => {
  let state = idle;
  let polls = 0;
  const calls = mockTransport(context, (path) => {
    if (path === "/status") return json(state);
    if (path === "/shows") {
      state = { ...active, phase: "dancing", mode: 100000 };
      return json(operation("show", "confirmed"), 202);
    }
    if (path === "/operations/show") {
      if (++polls === 1) return json(operation("show", "confirmed"));
      state = idle;
      return json(operation("show", "completed"));
    }
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  let show!: Promise<void>;
  act(() => { show = view.result.current.show(101, true); });
  await waitFor(() => assert.equal(view.result.current.operation?.state, "confirmed"));
  assert.equal(view.result.current.busy, true);
  await waitFor(() => assert.equal(view.result.current.ownsSession, true), { timeout: 1_800 });
  assert.ok(calls.includes("POST /pilot/heartbeat"));
  await act(() => show);
  assert.equal(view.result.current.operation?.state, "completed");
  assert.equal(view.result.current.busy, false);
  await waitFor(() => assert.equal(view.result.current.ownsSession, false), { timeout: 1_800 });
  view.unmount();
});


test("operator errors show the reason in the current language", async (context) => {
  mockTransport(context, (path, method) => {
    if (path === "/status") return json(idle);
    if (path === "/reservation" && method === "POST") return json({ detail: { reason_code: "LOONA_ENVIRONMENT_READ_ONLY" } }, 403);
  });
  const view = renderHook(({ labels }) => useLoona(labels), { initialProps: { labels: loonaLabels.en } });
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  await act(() => view.result.current.openPilot());
  assert.equal(view.result.current.error, loonaLabels.en.readOnly);
  view.rerender({ labels: loonaLabels.pl });
  assert.equal(view.result.current.error, loonaLabels.pl.readOnly);
});


test("a new view sees an existing shared reservation and STOP preserves it", async (context) => {
  let phase: "reserved" | "releasing" | "available" = "reserved";
  const calls = mockTransport(context, (path, method) => {
    if (path === "/status") return json(phase === "available" ? idle : active);
    if (path === "/reservation" && method === "GET") return json(reservation(phase));
    if (path === "/stop") return json(operation("stop", "completed"), 202);
    if (path === "/reservation?generation=1" && method === "DELETE") {
      phase = "available";
      return json(reservation("releasing"), 202);
    }
  });
  const first = renderHook(useLoona);
  await waitFor(() => assert.equal(first.result.current.ownsSession, true));
  first.unmount();
  const second = renderHook(useLoona);
  await waitFor(() => assert.equal(second.result.current.ownsSession, true));
  await act(() => second.result.current.stop());
  assert.equal(second.result.current.ownsSession, true);
  await act(() => second.result.current.closePilot());
  assert.equal(second.result.current.ownsSession, false);
  assert.ok(calls.includes("DELETE /reservation?generation=1"));
  assert.ok(!calls.includes("POST /pilot/heartbeat"));
  assert.ok(!calls.includes("POST /reservation"));
});

test("reconnecting cannot drive or release an unrelated pilot", async (context) => {
  let phase: "reserved" | "offline" | "other" = "reserved";
  const calls = mockTransport(context, (path, method) => {
    if (path === "/status") {
      if (phase === "offline") return Promise.reject(new TypeError("disconnected"));
      return json(active);
    }
    if (path === "/reservation" && method === "GET") return json(reservation(phase === "other" ? "other" : "reserved"));
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.ownsSession, true));
  phase = "offline";
  await waitFor(() => assert.equal(view.result.current.connected, false), { timeout: 1_800 });
  phase = "other";
  await waitFor(() => assert.equal(view.result.current.reservation?.phase, "other"), { timeout: 1_800 });
  assert.equal(view.result.current.ownsSession, false);
  await act(async () => {
    await view.result.current.move("forward");
    await view.result.current.closePilot();
  });
  assert.ok(!calls.includes("POST /movements"));
  assert.ok(calls.every(call => !call.startsWith("DELETE /")));
});

for (const scenario of ["restore", "existing", "status-retry", "stop-during-retry"] as const) {
  test("display upload and preview recovery: " + scenario, async (context) => {
    let state = idle;
    let polls = 0;
    let restoring = false;
    let statusUnavailable = scenario === "status-retry" || scenario === "stop-during-retry";
    let release!: () => void;
    const accepted = new Promise<void>(resolve => { release = resolve; });
    const image = new File(["test image"], "screen.JPG");
    const calls = mockTransport(context, (path, method, init) => {
      if (path === "/status") {
        if (restoring && statusUnavailable) return json({}, 503);
        return json(state);
      }
      if (path === "/stop") return json(operation("stop", "completed"), 202);
      if (path === "/reservation" && method === "GET") return json(reservation(state.phase === "idle" ? "available" : "reserved"));
    if (path === "/reservation" && method === "POST") {
        state = { ...active, media: { id: "original", phase: "connected", frame_age_seconds: 0.1 } };
        return json(reservation("reserved"), 202);
      }
      if (path === "/blockly/display") {
        assert.equal(init?.body, image);
        assert.equal(new Headers(init?.headers).get("Content-Type"), "image/jpeg");
        state = { ...state, mode: 3000, busy: true };
        return json(operation("display", "confirmed"), 202);
      }
      if (path === "/operations/display") {
        ++polls;
        return accepted.then(() => {
          restoring = true;
          state = scenario === "existing"
            ? { ...active, media: { id: "original", phase: "connected", frame_age_seconds: 0.1 } }
            : active;
          return json(operation("display", "completed"));
        });
      }
    });
    const view = renderHook(useLoona);
    await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
    await act(async () => assert.equal(await view.result.current.showFile(image), false));
    await act(() => view.result.current.openPilot());
    await waitFor(() => assert.equal(view.result.current.status?.phase, "active"), { timeout: 1_800 });
    await waitFor(() => assert.equal(view.result.current.ownsSession, true), { timeout: 1_800 });
    let display!: Promise<boolean>;
    act(() => { display = view.result.current.showFile(image); });
    await waitFor(() => assert.equal(view.result.current.operation?.state, "confirmed"));
    assert.equal(view.result.current.displaying, true);
    assert.equal(view.result.current.resumePreview, 0);
    await act(async () => {
      release();
      assert.equal(await display, true);
    });
    assert.equal(polls, 1);
    assert.equal(view.result.current.displaying, false);
    if (statusUnavailable) {
      assert.equal(view.result.current.previewRecoveryPending, true);
      assert.equal(view.result.current.resumePreview, 0);
      if (scenario === "stop-during-retry") {
        await act(() => view.result.current.stop());
        assert.equal(view.result.current.previewRecoveryPending, false);
      } else {
        await waitFor(() => assert.equal(view.result.current.ownsSession, false), { timeout: 2_500 });
      }
      statusUnavailable = false;
      await waitFor(() => {
        assert.equal(view.result.current.connected, true);
        assert.equal(view.result.current.ownsSession, true);
        assert.equal(view.result.current.previewRecoveryPending, false);
        assert.equal(view.result.current.status?.mode, 1000);
      }, { timeout: 2_500 });
    }
    assert.equal(view.result.current.status?.mode, 1000);
    assert.equal(view.result.current.resumePreview, scenario === "restore" || scenario === "status-retry" ? 1 : 0);
    assert.equal(calls.filter(call => call === "POST /blockly/display").length, 1);
  });
}

const brake = { onStop: () => {}, stopDisabled: true };

test("the centre brake remains independent of movement permissions", () => {
  const commands: string[] = [];
  const props = {
    label: "Pilot", labels: loonaLabels.pl, enabled: [] as const,
    onDirection: (direction: string) => commands.push(direction),
    onStop: () => commands.push("stop"), stopDisabled: true,
  };
  const view = render(createElement(DirectionPad, props));
  const stop = screen.getByRole("button", { name: "STOP" }) as HTMLButtonElement;
  assert.equal(stop.style.gridRow, "2");
  assert.equal(stop.style.gridColumn, "2");
  assert.equal(stop.disabled, true);
  fireEvent.click(stop);
  view.rerender(createElement(DirectionPad, { ...props, stopDisabled: false }));
  assert.equal(stop.disabled, false);
  fireEvent.click(screen.getByRole("button", { name: "Lewo" }));
  fireEvent.click(stop);
  assert.deepEqual(commands, ["stop"]);
});

test("the centre brake cancels the running program without submitting a direction", async (context) => {
  const calls = mockTransport(context, path => {
    if (path === "/program") return json({ phase: "running", steps: [], direction_input: "step-token" });
    if (path === "/status") return json(active);
    if (path === "/reservation") return json({ ...reservation("reserved"), program_running: true });
    if (path === "/stop") return json(operation("stop", "completed"));
  });
  const session = renderHook(useLoona);
  await waitFor(() => assert.equal(session.result.current.reservation?.program_running, true));
  render(createElement(LoonaProgramming, {
    language: "pl", generation: 1, movementToken: active.movement_token,
    onStop: () => void session.result.current.stop(), stopDisabled: false,
  }));
  await waitFor(() => assert.equal((screen.getByRole("button", { name: "Lewo" }) as HTMLButtonElement).disabled, false));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "STOP" })); });
  assert.deepEqual(calls.filter(call => call.startsWith("POST ")), ["POST /stop"]);
});

test("programming starts with an active reservation and shows feedback from the server", async (context) => {
  mockTransport(context, (path, method, init) => {
    if (path !== "/program") return;
    if (method === "GET") return json({ phase: "idle", steps: [] });
    assert.deepEqual(JSON.parse(String(init?.body)), {
      blocks: ["stop", "status", "frame", "head", "frame"], generation: 7,
    });
    return json({
      phase: "completed", steps: [{ block: "frame", state: "completed", detail: "Odebrano świeżą klatkę." }],
    }, 202);
  });
  const view = render(createElement(LoonaProgramming, { ...brake, language: "pl", generation: 7 }));
  const start = await screen.findByRole("button", { name: "Uruchom program" }) as HTMLButtonElement;
  await waitFor(() => assert.equal(start.disabled, false));
  assert.equal(screen.queryByRole("checkbox", { name: /Potwierdzam/ }), null);
  const left = screen.getByRole("button", { name: "Lewo" }) as HTMLButtonElement;
  assert.equal(left.disabled, true);
  view.rerender(createElement(LoonaProgramming, { ...brake, language: "pl" }));
  assert.equal(start.disabled, true);
  view.rerender(createElement(LoonaProgramming, { ...brake, language: "pl", generation: 7 }));
  fireEvent.click(start);
  assert.ok(await screen.findByText(/Odebrano świeżą klatkę/));
});


test("programming keeps edits when returning to the tab and ignores a GET from before start", async (context) => {
  let reads = 0;
  let finishOldRead!: (value: Response) => void;
  const oldRead = new Promise<Response>(resolve => { finishOldRead = resolve; });
  mockTransport(context, (path, method, init) => {
    if (path !== "/program") return;
    if (method === "GET") {
      reads += 1;
      return reads === 2 ? oldRead : json({ phase: "idle", steps: [] });
    }
    assert.equal(JSON.parse(String(init?.body)).blocks.length, 6);
    return json({ phase: "running", steps: [] }, 202);
  });
  const props = { ...brake, language: "pl", generation: 7 } as const;
  const view = render(createElement(LoonaProgramming, props));
  fireEvent.click(await screen.findByRole("button", { name: "Dodaj blok" }));
  assert.ok(screen.getByText("6. Odczytaj stan"));
  view.rerender(createElement(LoonaProgramming, { ...props, active: false }));
  view.rerender(createElement(LoonaProgramming, props));
  assert.ok(screen.getByText("6. Odczytaj stan"));

  await waitFor(() => assert.equal(reads, 2));
  fireEvent.click(screen.getByRole("button", { name: "Uruchom program" }));
  await screen.findByText("W toku");
  await act(async () => { finishOldRead(json({ phase: "idle", steps: [] })); });
  assert.equal(screen.getByRole("status").textContent, "W toku");
});

test("successful polling clears a read error and preserves the last submission error", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  mockTransport(context, (path, method) => {
    if (path !== "/program") return;
    if (method !== "GET") return json({ detail: "Odmowa programu z testu." }, 409);
    reads += 1;
    return reads === 2 ? json({}, 503) : json({ phase: "idle", steps: [] });
  });
  await act(async () => {
    render(createElement(LoonaProgramming, { ...brake, language: "pl", generation: 7 }));
  });
  const start = screen.getByRole("button", { name: "Uruchom program" }) as HTMLButtonElement;
  assert.equal(start.disabled, false);
  await act(async () => { fireEvent.click(start); });
  assert.ok(screen.getByText("Odmowa programu z testu."));

  await act(async () => { context.mock.timers.tick(500); });
  assert.ok(screen.getByText("Nie udało się odczytać programu."));
  await act(async () => { context.mock.timers.tick(500); });
  assert.equal(screen.queryByText("Nie udało się odczytać programu."), null);
  assert.ok(screen.getByText("Odmowa programu z testu."));
});

test("programming submits one operator direction for the waiting step", async (context) => {
  const calls = mockTransport(context, (path, method, init) => {
    if (path === "/program") return json({ phase: "running", steps: [], direction_input: "step-token" });
    if (path !== "/program/direction") return;
    assert.equal(method, "POST");
    assert.deepEqual(JSON.parse(String(init?.body)), { input_id: "step-token", direction: "left", movement_token: active.movement_token });
    return json({ phase: "running", steps: [], direction_input: null }, 202);
  });
  await act(async () => {
    render(createElement(LoonaProgramming, { ...brake, language: "pl", generation: 7, movementToken: active.movement_token }));
  });
  const left = screen.getByRole("button", { name: "Lewo" }) as HTMLButtonElement;
  assert.equal(left.disabled, false);
  await act(async () => { fireEvent.click(left); });
  assert.equal(screen.getByRole("button", { name: "Lewo" }), left);
  assert.equal(left.disabled, true);
  fireEvent.click(left);
  assert.equal(calls.filter(call => call === "POST /program/direction").length, 1);
});

test("settings show confirmed values and only allow supported privacy changes in a stopped session", () => {
  const calls: unknown[] = [];
  const props = {
    language: "pl" as const,
    styles: {},
    settings: { microphone: false, camera: true, is_auto_drive_out: true },
    switches: ["microphone", "camera"] as ("microphone" | "camera")[],
    enabled: true,
    canRead: true,
    canStart: true, connected: true, busy: false, onRecharge: async (key: string, value: boolean | number) => { calls.push([key, value]); return true; },
    onStart: async () => true, onCancel: async () => true,
    onRead: async () => {},
    onSet: async (key: string, value: boolean) => { calls.push([key, value]); return true; },
  };
  const view = render(createElement(LoonaSettings, props));
  const microphone = screen.getByRole("switch", { name: "Mikrofon" });
  assert.equal(microphone.getAttribute("aria-checked"), "false");
  assert.equal(screen.queryByRole("switch", { name: "Automatyczne opuszczanie stacji" }), null);
  fireEvent.click(microphone);
  assert.deepEqual(calls, [["microphone", true]]);
  assert.equal(microphone.getAttribute("aria-checked"), "false");
  view.rerender(createElement(LoonaSettings, { ...props, settings: { ...props.settings, recharge_battery: 20 },
    recharge: ["is_auto_drive_out", "recharge_battery"], limits: { recharge_battery: { min: 20, max: 45 } },
    cycleSupported: true }));
  assert.ok(screen.getByRole("switch", { name: "Automatyczne opuszczanie stacji" }));
  const threshold = screen.getByRole("spinbutton", { name: "Próg baterii do ładowania" });
  fireEvent.change(threshold, { target: { value: "46" } });
  assert.equal(threshold.getAttribute("aria-invalid"), "true");
  assert.equal(screen.getByRole("alert").textContent, "20 – 45");
  assert.ok((screen.getByRole("button", { name: "Zapisz" }) as HTMLButtonElement).disabled);
  fireEvent.change(threshold, { target: { value: "30" } });
  assert.equal(threshold.getAttribute("aria-invalid"), "false");
  assert.equal(screen.queryByRole("alert"), null);
  fireEvent.click(screen.getByRole("button", { name: "Zapisz" }));
  assert.deepEqual(calls, [["microphone", true], ["recharge_battery", 30]]);
  const chargingProps = { ...props, settings: { ...props.settings, recharge_priority: 0 },
    recharge: ["is_auto_drive_out", "recharge_priority"], limits: { recharge_priority: { min: 0, max: 1 } }, cycleSupported: true };
  view.rerender(createElement(LoonaSettings, { ...chargingProps, section: "charging" }));
  assert.equal(screen.queryByRole("switch", { name: "Mikrofon" }), null);
  const priority = screen.getByRole("combobox", { name: "Priorytet ładowania" });
  fireEvent.change(priority, { target: { value: "1" } });
  fireEvent.click(screen.getByRole("button", { name: "Zapisz" }));
  assert.deepEqual(calls.at(-1), ["recharge_priority", 1]);
  const activeCycle = { id: "cycle", phase: "charging" as const, battery: 52, target_battery: 70,
    mode: null, detail: "Ładowanie", session_operation: null };
  const cancelProps = { ...chargingProps, section: "charging" as const, cycle: activeCycle,
    onCancel: async () => { calls.push("cancel"); return true; } };
  view.rerender(createElement(LoonaSettings, { ...cancelProps, busy: true }));
  const cancel = screen.getByRole("button", { name: "Przerwij i odzyskaj sesję" }) as HTMLButtonElement;
  assert.ok(cancel.disabled);
  fireEvent.click(cancel);
  assert.equal(calls.includes("cancel"), false);
  view.rerender(createElement(LoonaSettings, { ...cancelProps, busy: false }));
  assert.equal(cancel.disabled, false);
  fireEvent.click(cancel);
  assert.equal(calls.at(-1), "cancel");
  view.rerender(createElement(LoonaSettings, { ...chargingProps, section: "interaction" }));
  assert.equal(screen.queryByRole("switch", { name: "Automatyczne opuszczanie stacji" }), null);
  assert.equal(screen.queryByRole("button", { name: "Rozpocznij cykl ładowania" }), null);
  const interactionSwitch = screen.getByRole("switch", { name: "Mikrofon" });
  view.rerender(createElement(LoonaSettings, { ...props, section: "interaction", enabled: false }));
  assert.ok((interactionSwitch as HTMLButtonElement).disabled);
  view.rerender(createElement(LoonaSettings, { ...props, switches: undefined }));
  assert.equal(screen.queryByRole("switch"), null);
});
