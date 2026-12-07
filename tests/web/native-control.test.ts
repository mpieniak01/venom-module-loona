import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

import {
  LOONA_API_PREFIX,
  type LoonaOperation,
  type LoonaStatus,
} from "../../web-next/lib/loona-api";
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

type Route = (path: string, method: string) => Response | Promise<Response> | undefined;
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
    if (path === "/pilot/heartbeat") return new Response(null, { status: 204 });
    const result = route(path, method);
    assert.ok(result, `Unexpected request ${method} ${path}`);
    return result;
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
  await waitFor(() => assert.equal(view.result.current.status?.phase, "active"), { timeout: 1_800 });
  assert.equal(view.result.current.ownsSession, true);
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
  assert.equal(view.result.current.ownsSession, true);
  await waitFor(() => assert.ok(calls.includes("POST /pilot/heartbeat")), { timeout: 1_800 });
  await act(() => show);
  assert.equal(view.result.current.operation?.state, "completed");
  assert.equal(view.result.current.busy, false);
  await waitFor(() => assert.equal(view.result.current.ownsSession, false), { timeout: 1_800 });
  view.unmount();
});
