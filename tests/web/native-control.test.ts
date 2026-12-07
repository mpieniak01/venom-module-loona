import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

import {
  LOONA_API_PREFIX,
  type LoonaOperation,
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
const active: LoonaStatus = { ...idle, phase: "active", mode: 1000, posture: 50000 };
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
  await act(() => view.result.current.move("forward", true));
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
    if (path === "/pilot" && method === "POST") {
      state = active;
      return json(operation("open", "confirmed"), 202);
    }
    if (path === "/pose" || path === "/brightness") {
      settings.push([path, JSON.parse(String(init?.body))]);
      return json(operation(path, path === "/pose" ? "completed" : "confirmed"), 202);
    }
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  await act(async () => assert.equal(await view.result.current.setBrightness(46), false));
  await act(() => view.result.current.openPilot());
  await waitFor(() => assert.equal(view.result.current.ownsSession, true), { timeout: 1_800 });
  await act(async () => assert.equal(await view.result.current.setPose("head", 700, false), false));
  await act(async () => assert.equal(await view.result.current.setPose("right-ear", 1800, true), true));
  await act(async () => assert.equal(await view.result.current.setBrightness(46), true));
  assert.deepEqual(settings, [
    ["/pose", { axis: "right-ear", position: 1800, operator_ready: true }],
    ["/brightness", { level: 46 }],
  ]);
  view.unmount();
});

test("STOP supersedes a pending command and follows its HTTP submission", async (context) => {
  let state = idle;
  let acceptMove!: (response: Response) => void;
  const submission = new Promise<Response>((resolve) => { acceptMove = resolve; });
  const calls = mockTransport(context, (path, method) => {
    if (path === "/status") return json(state);
    if (path === "/pilot" && method === "POST") {
      state = active;
      return json(operation("open", "confirmed"), 202);
    }
    if (path === "/movements") return submission;
    if (path === "/stop") return json(operation("stop", "completed"), 202);
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  await act(() => view.result.current.openPilot());
  await waitFor(() => assert.equal(view.result.current.ownsSession, true), { timeout: 1_800 });
  let move!: Promise<void>;
  let stop!: Promise<void>;
  act(() => {
    move = view.result.current.move("forward", true);
    stop = view.result.current.stop();
  });
  assert.equal(calls.filter((call) => call === "POST /movements").length, 1);
  assert.ok(!calls.includes("POST /stop"));
  await act(async () => {
    acceptMove(json(operation("move", "sent"), 202));
    await Promise.all([move, stop]);
  });
  assert.ok(calls.includes("POST /stop"));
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
  mockTransport(context, (path) => {
    if (path === "/status") return json(idle);
    if (path === "/pilot") return json({ detail: { reason_code: "LOONA_ENVIRONMENT_READ_ONLY" } }, 403);
  });
  const view = renderHook(({ labels }) => useLoona(labels), { initialProps: { labels: loonaLabels.en } });
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  await act(() => view.result.current.openPilot());
  assert.equal(view.result.current.error, loonaLabels.en.readOnly);
  view.rerender({ labels: loonaLabels.pl });
  assert.equal(view.result.current.error, loonaLabels.pl.readOnly);
});

test("reconnecting cannot drive or close another panel's session before heartbeat verifies ownership", async (context) => {
  let phase: "idle" | "owned" | "offline" | "other" = "idle";
  let rejectOwner!: (response: Response) => void;
  const recheck = new Promise<Response>((resolve) => { rejectOwner = resolve; });
  let verifying = false;
  const calls = mockTransport(context, (path, method, init) => {
    if (path === "/status") {
      if (phase === "offline") return Promise.reject(new TypeError("disconnected"));
      return json(phase === "idle" ? idle : active);
    }
    if (path === "/pilot" && method === "POST") {
      phase = "owned";
      return json(operation("owner", "confirmed"), 202);
    }
    if (path === "/pilot/heartbeat" && phase === "other") {
      assert.deepEqual(JSON.parse(String(init?.body)), { operation_id: "owner" });
      verifying = true;
      return recheck;
    }
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  await act(() => view.result.current.openPilot());
  await waitFor(() => assert.equal(view.result.current.ownsSession, true), { timeout: 1_800 });
  phase = "offline";
  await waitFor(() => assert.equal(view.result.current.connected, false), { timeout: 1_800 });
  phase = "other";
  await waitFor(() => {
    assert.ok(verifying);
    assert.equal(view.result.current.status?.phase, "active");
    assert.equal(view.result.current.checkingSession, true);
    assert.equal(view.result.current.ownsSession, false);
  }, { timeout: 1_800 });
  await act(async () => {
    await view.result.current.move("forward", true);
    await view.result.current.closePilot();
    rejectOwner(json({ detail: "No longer the owner" }, 409));
  });
  await waitFor(() => assert.equal(view.result.current.checkingSession, false));
  assert.equal(view.result.current.ownsSession, false);
  assert.ok(!calls.includes("POST /movements"));
  assert.ok(!calls.includes("DELETE /pilot"));
});

test("STOP preserves ownership if the earlier pilot POST succeeds after observation is cancelled", async (context) => {
  let state = idle;
  let acceptPilot!: (response: Response) => void;
  const submission = new Promise<Response>((resolve) => { acceptPilot = resolve; });
  const calls = mockTransport(context, (path, method, init) => {
    if (path === "/status") return json(state);
    if (path === "/pilot" && method === "POST") return submission;
    if (path === "/stop") return json(operation("stop", "completed"), 202);
    if (path === "/pilot/heartbeat") {
      assert.deepEqual(JSON.parse(String(init?.body)), { operation_id: "late-owner" });
      return new Response(null, { status: 204 });
    }
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  let open!: Promise<void>;
  let stop!: Promise<void>;
  act(() => {
    open = view.result.current.openPilot();
    stop = view.result.current.stop();
  });
  assert.ok(!calls.includes("POST /stop"));
  await act(async () => {
    state = active;
    acceptPilot(json(operation("late-owner", "queued"), 202));
    await Promise.all([open, stop]);
  });
  assert.ok(calls.includes("POST /stop"));
  assert.ok(!calls.includes("GET /operations/late-owner"));
  await waitFor(() => assert.equal(view.result.current.ownsSession, true), { timeout: 1_800 });
});

test("the session token survives a failed operation read and can be verified again", async (context) => {
  let state = idle;
  const calls = mockTransport(context, (path, method, init) => {
    if (path === "/status") return json(state);
    if (path === "/pilot" && method === "POST") {
      state = active;
      return json(operation("owner", "queued"), 202);
    }
    if (path === "/operations/owner") return Promise.reject(new TypeError("status connection lost"));
    if (path === "/pilot/heartbeat") {
      assert.deepEqual(JSON.parse(String(init?.body)), { operation_id: "owner" });
      return new Response(null, { status: 204 });
    }
    if (path === "/pilot" && method === "DELETE") {
      return json(operation("close", "completed"), 202);
    }
  });
  const view = renderHook(useLoona);
  await waitFor(() => assert.equal(view.result.current.status?.phase, "idle"));
  await act(() => view.result.current.openPilot());
  assert.equal(view.result.current.error, "status connection lost");
  await waitFor(() => assert.equal(view.result.current.ownsSession, true), { timeout: 1_800 });
  await act(() => view.result.current.closePilot());
  assert.ok(calls.includes("DELETE /pilot"));
  assert.equal(view.result.current.ownsSession, false);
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
      if (path === "/pilot" && method === "POST") {
        state = { ...active, media: { id: "original", phase: "connected", frame_age_seconds: 0.1 } };
        return json(operation("owner", "confirmed"), 202);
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
