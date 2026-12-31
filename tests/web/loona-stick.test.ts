import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

import { LOONA_API_PREFIX } from "../../web-next/lib/loona-api";
import { stickDrive, useLoonaStick } from "../../web-next/lib/use-loona-stick";

afterEach(cleanup);

function fixture(t: TestContext, neutral?: Promise<Response>) {
  const calls: string[] = [];
  const samples: Array<Record<string, unknown>> = [];
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  t.after(() => { Reflect.deleteProperty(document, "hidden"); });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.method, "POST");
    if (url === LOONA_API_PREFIX + "/stop") {
      calls.push("stop");
      assert.equal(init.keepalive, true);
      return Response.json({ state: "confirmed" });
    }
    assert.equal(url, LOONA_API_PREFIX + "/teleop");
    const sample = JSON.parse(String(init.body));
    calls.push(sample.intent);
    samples.push(sample);
    if (neutral && sample.intent === "neutral") return neutral;
    return Response.json({ token: "token-" + samples.length, state: sample.token ? "moving" : "ready" });
  });
  const view = renderHook(({ allowed, generation }) => useLoonaStick(allowed, "local", generation),
    { initialProps: { allowed: true, generation: 1 } });
  const frame = (media = "local", n = 7, age = 0) => {
    act(() => view.result.current.onFrame({ media, frame: n, time: performance.now() - age }));
  };
  const stick = (x: number, y: number) => act(() => view.result.current.onStick(x, y));
  return { view, calls, samples, frame, stick };
}

test("headings preserve steering, limit speed and never turn a neutral stick into motion", () => {
  assert.equal(stickDrive(0, 0), null);
  assert.equal(stickDrive(Number.NaN, 1), null);
  assert.deepEqual(stickDrive(0, -0.5), { direction: "backward", steer: 0, speed: 20 });
  assert.deepEqual(stickDrive(0.3, 0.4), { direction: "forward", steer: 60, speed: 20 });
  assert.deepEqual(stickDrive(-2, 0), { direction: "left", steer: 0, speed: 40 });
  assert.deepEqual(stickDrive(1, 0), { direction: "right", steer: 0, speed: 40 });
});

test("no auto-arm, no shared preview driving, one grant per sample and immediate stop on release", async t => {
  const { view, calls, samples, frame, stick } = fixture(t);
  frame("shared");
  stick(1, 0);
  frame();
  assert.equal(view.result.current.ready, true);
  assert.deepEqual(calls, []);
  stick(0, 0.5);
  await waitFor(() => assert.ok(samples.length >= 2));
  frame("local", 12);
  await waitFor(() => assert.ok(samples.some(s => s.frame === 12)));
  stick(0, 0);
  await waitFor(() => assert.equal(view.result.current.busy, false));
  assert.deepEqual(samples[0], { media: "local", frame: 7, observation: "camera", operator_ready: true, token: "", intent: "neutral" });
  assert.equal(samples[1].speed, 20);
  assert.equal(samples[1].direction, "forward");
  for (const [i, sample] of samples.entries()) assert.equal(sample.token, i ? "token-" + i : "");
  assert.equal(calls.at(-1), "stop");
});

test("a late neutral grant after release cannot send a move", async t => {
  let resolve!: (response: Response) => void;
  const { view, calls, frame, stick } = fixture(t, new Promise(done => { resolve = done; }));
  frame();
  stick(0, 1);
  stick(0, 0);
  stick(0, 1);
  resolve(Response.json({ token: "late", state: "ready" }));
  await waitFor(() => assert.equal(view.result.current.busy, false));
  assert.deepEqual(calls, ["neutral", "stop"]);
});

test("old frames and a changed direction require centering before a new gesture", async t => {
  const { view, calls, frame, stick } = fixture(t);
  frame("local", 1, 301);
  stick(0, 1);
  await waitFor(() => assert.equal(view.result.current.busy, false));
  assert.deepEqual(calls, ["stop"]);
  frame();
  stick(0, 1);
  assert.deepEqual(calls, ["stop"]);
  stick(0, 0);
  stick(0, 1);
  await waitFor(() => assert.ok(calls.includes("move")));
  stick(1, 0);
  await waitFor(() => assert.equal(view.result.current.busy, false));
  const count = calls.length;
  stick(1, 0);
  assert.equal(calls.length, count);
  assert.equal(calls.at(-1), "stop");
  assert.equal(view.result.current.issue, "releaseStick");
});

test("a rejected neutral grant causes STOP without retrying", async t => {
  const { view, calls, frame, stick } = fixture(t, Promise.resolve(Response.json({ detail: "TELEOP_LOCKED" }, { status: 409 })));
  frame();
  stick(0, 1);
  await waitFor(() => assert.equal(view.result.current.busy, false));
  assert.deepEqual(calls, ["neutral", "stop"]);
});

for (const event of ["blur", "pagehide", "reservation", "camera", "disabled", "unmount"]) {
  test("a held stick stops on " + event, async t => {
    const { view, calls, frame, stick } = fixture(t);
    frame();
    stick(0, 1);
    await waitFor(() => assert.ok(calls.includes("move")));
    if (event === "reservation") view.rerender({ allowed: true, generation: 2 });
    else if (event === "disabled") view.rerender({ allowed: false, generation: 1 });
    else if (event === "camera") frame("other");
    else if (event === "unmount") view.unmount();
    else act(() => { window.dispatchEvent(new window.Event(event)); });
    assert.equal(calls.at(-1), "stop");
    if (event !== "unmount") {
      await waitFor(() => assert.equal(view.result.current.busy, false));
      frame();
      stick(0, 1);
      assert.equal(calls.at(-1), "stop");
    }
  });
}

test("frozen local video interrupts a hold even if the peer stays connected", async t => {
  const { view, calls, frame, stick } = fixture(t);
  frame();
  stick(0, 0.5);
  await waitFor(() => assert.ok(calls.includes("move")));
  frame("local", 7, 300);
  await waitFor(() => assert.equal(view.result.current.busy, false));
  assert.equal(calls.at(-1), "stop");
  assert.equal(view.result.current.issue, "releaseStick");
  frame("local", 8);
  stick(0, 0.5);
  assert.equal(calls.at(-1), "stop");
});

test("Escape and STOP sequence: cancelling the joystick before onStop sends one stop only", async t => {
  const { view, calls, frame, stick } = fixture(t);
  frame();
  stick(0, 1);
  await waitFor(() => assert.ok(calls.includes("move")));
  act(() => {
    view.result.current.onStick(0, 0);
    assert.equal(view.result.current.stopDrive(), true, "the page must skip its usual stop while a joystick stop is pending");
  });
  await waitFor(() => assert.equal(view.result.current.busy, false));
  assert.equal(calls.filter(action => action === "stop").length, 1);
  act(() => {
    assert.equal(view.result.current.stopDrive(), false, "arrows and programs still need the usual stop");
  });
});
