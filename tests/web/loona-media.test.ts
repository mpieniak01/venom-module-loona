import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { LoonaMediaSession, type LoonaMediaState } from "../../web-next/lib/loona-webrtc";

function replaceGlobal(t: TestContext, name: string, value: unknown) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  });
}

function track() {
  let stopped = false;
  return { stop: () => { stopped = true; }, addEventListener: () => undefined, isStopped: () => stopped };
}

async function until(predicate: () => boolean) {
  const limit = performance.now() + 1500;
  while (!predicate() && performance.now() < limit) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(predicate(), "the expected WebRTC event was received");
}

test("preview waits for the operator, sends the offer before ICE and discards a late microphone grant", async (t) => {
  const calls: string[] = [];
  const signals: Array<{ type: string; ice?: { candidate: string } }> = [];
  const changes: LoonaMediaState[] = [];
  const transmitted: unknown[] = [];
  const silence = track();
  const microphone = track();
  let resolvePermission: (source: unknown) => void = () => undefined;
  const permission = new Promise((resolve) => { resolvePermission = resolve; });

  replaceGlobal(t, "navigator", { mediaDevices: { getUserMedia: () => permission } });
  replaceGlobal(t, "RTCRtpReceiver", {
    getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }] }),
  });
  replaceGlobal(t, "AudioContext", class {
    createMediaStreamDestination() {
      return { stream: { getAudioTracks: () => [silence] } };
    }
    createOscillator() {
      return { connect: () => ({ connect: () => undefined }), start: () => undefined };
    }
    createGain() { return { gain: { value: 1 } }; }
    async resume() {}
    async close() {}
  });

  replaceGlobal(t, "RTCPeerConnection", class {
    onicecandidate?: (event: { candidate: { toJSON: () => { candidate: string } } }) => void;
    onconnectionstatechange?: () => void;
    connectionState = "new";
    localDescription: { type: string; sdp: string } | null = null;

    addTransceiver() {
      return {
        setCodecPreferences: () => undefined,
        sender: { replaceTrack: async (value: unknown) => { transmitted.push(value); } },
      };
    }
    createDataChannel() {}
    async createOffer() { return { type: "offer", sdp: "test-sdp" }; }
    async setLocalDescription(description: { type: string; sdp: string }) {
      this.localDescription = description;
      for (const candidate of ["first", "second"]) {
        this.onicecandidate?.({ candidate: { toJSON: () => ({ candidate }) } });
      }
    }
    async setRemoteDescription() {
      this.connectionState = "connected";
      this.onconnectionstatechange?.();
    }
    close() { calls.push("peer.close"); }
  });

  let open = false;
  const events = [{ type: "go" }, { type: "answer", sdp: "test-answer" }];
  replaceGlobal(t, "fetch", async (target: string, init?: RequestInit) => {
    const path = target.replace("/api/loona/v1", "");
    const method = init?.method ?? "GET";
    assert.ok(target.startsWith("/api/loona/v1/"), "requests stay inside the module API");
    calls.push(method + " " + path);
    if (path === "/status") return Response.json({ media: open ? { id: "local-peer" } : null });
    if (method === "POST" && path === "/media") {
      open = true;
      return Response.json({ id: "open-operation", state: "queued" });
    }
    if (path === "/operations/open-operation") return Response.json({ state: "sent" });
    if (path === "/media/local-peer/events") {
      const event = events.shift();
      if (event) return Response.json(event);
      return new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) reject(init.signal.reason);
        else init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }
    if (path === "/media/local-peer/signal") {
      signals.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE" && path === "/media/local-peer") return new Response(null, { status: 204 });
    assert.fail("Unexpected request: " + method + " " + path);
  });

  const audio = { muted: true, srcObject: null, pause: () => undefined } as unknown as HTMLAudioElement;
  const video = { srcObject: null } as unknown as HTMLVideoElement;
  const session = new LoonaMediaSession(video, audio, (state) => changes.push(state));
  t.after(() => session.close());
  assert.equal(calls.length, 0);

  const running = session.start();
  await until(() => changes.at(-1)?.phase === "connected" && signals.filter((message) => message.type === "ice").length === 2);
  assert.deepEqual(
    signals.filter(({ type }) => type !== "connected").map(({ type, ice }) => [type, ice?.candidate]),
    [["offer", undefined], ["ice", "first"], ["ice", "second"]],
  );

  const talking = session.startTalking();
  session.stopTalking();
  resolvePermission({ getAudioTracks: () => [microphone], getTracks: () => [microphone] });
  await talking;
  assert.equal(microphone.isStopped(), true);
  assert.ok(!transmitted.includes(microphone));
  assert.equal(changes.at(-1)?.talking, false);

  session.close();
  await running;
  assert.equal(changes.at(-1)?.phase, "closed");
  assert.ok(calls.includes("DELETE /media/local-peer"));
  assert.ok(calls.includes("peer.close"));
  assert.equal(silence.isStopped(), true);
});


test("closing an opening preview cleans up the peer even if the POST has not returned", async (t) => {
  const calls: string[] = [];
  let acceptPreview!: (response: Response) => void;
  const submitted = new Promise<Response>((resolve) => { acceptPreview = resolve; });
  let polls = 0;
  replaceGlobal(t, "RTCPeerConnection", class {});
  replaceGlobal(t, "AudioContext", class {
    async resume() {}
    async close() {}
  });
  replaceGlobal(t, "fetch", async (target: string, init?: RequestInit) => {
    const path = target.replace("/api/loona/v1", "");
    const method = init?.method ?? "GET";
    calls.push(method + " " + path);
    if (path === "/status") {
      return Response.json({ media: polls >= 2 ? { id: "cancelled-peer" } : null });
    }
    if (path === "/media" && method === "POST") return submitted;
    if (path === "/operations/late-operation") {
      assert.equal(init?.signal?.aborted, false);
      return Response.json({ state: ++polls === 1 ? "queued" : "sent" });
    }
    if (path === "/media/cancelled-peer" && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    assert.fail("Unexpected request: " + method + " " + path);
  });

  const audio = { muted: true, srcObject: null, pause: () => undefined } as unknown as HTMLAudioElement;
  const video = { srcObject: null } as unknown as HTMLVideoElement;
  const changes: LoonaMediaState[] = [];
  const session = new LoonaMediaSession(video, audio, (state) => changes.push(state));
  t.after(() => session.close());
  const running = session.start();
  await until(() => calls.includes("POST /media"));
  session.close();
  assert.equal(changes.at(-1)?.phase, "closed");
  acceptPreview(Response.json({ id: "late-operation", state: "queued" }));
  await running;
  assert.equal(calls.filter((call) => call === "DELETE /media/cancelled-peer").length, 1);
  assert.ok(!calls.some((call) => call.endsWith("/events")));
  assert.equal(changes.at(-1)?.phase, "closed");
});

test("pending camera close blocks opening without retrying or renewing the pilot", async (t) => {
  replaceGlobal(t, "RTCPeerConnection", class {});
  replaceGlobal(t, "AudioContext", class {
    async resume() {}
    async close() {}
  });
  const calls: string[] = [];
  let pending = true;
  let detail = "Loona nie potwierdziła jeszcze zamknięcia mediów. Jeśli to trwa, otwórz ponownie sesję pilota.";
  replaceGlobal(t, "fetch", async (target: string, init?: RequestInit) => {
    const path = target.replace("/api/loona/v1", "");
    calls.push((init?.method ?? "GET") + " " + path);
    if (path === "/status") return Response.json({ media: null, media_stopping: pending || undefined });
    return Response.json({ detail }, { status: 409 });
  });
  async function attempt() {
    const changes: LoonaMediaState[] = [];
    const audio = { pause() {} } as HTMLAudioElement;
    const session = new LoonaMediaSession({} as HTMLVideoElement, audio, state => changes.push(state));
    await session.start();
    assert.equal(changes.at(-1)?.phase, "closed");
    assert.equal(session.connectedPeerId, null);
    return changes.at(-1)?.issue;
  }
  assert.equal(await attempt(), "stopping");
  assert.deepEqual(calls.splice(0), Array(13).fill("GET /status"));
  pending = false;
  assert.equal(await attempt(), "stopping");
  detail = "Poczekaj na gotową sesję pilota.";
  assert.equal(await attempt(), "connection");
  assert.deepEqual(calls, ["GET /status", "POST /media", "GET /status", "POST /media"]);
});
