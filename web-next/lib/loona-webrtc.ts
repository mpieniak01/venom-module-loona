import { LOONA_API_PREFIX, LoonaHttpError, loonaRequest, type LoonaOperation, type LoonaStatus } from "./loona-api";

export type LoonaMediaIssue = "inUse" | "stopping" | "unsupported" | "timeout" | "connection" | "microphone" | "listening";
export type LoonaMediaPhase = "opening" | "connecting" | "connected" | "reconnecting" | "closed";

export interface LoonaMediaState {
  phase: LoonaMediaPhase;
  hasVideo: boolean;
  hasAudio: boolean;
  listening: boolean;
  talking: boolean;
  issue?: LoonaMediaIssue;
}

type MediaEvent =
  | { type: "go" | "closed" }
  | { type: "answer"; sdp: string }
  | ({ type: "ice"; candidate: string } & RTCIceCandidateInit);

class MediaFailure extends Error {
  constructor(readonly issue: LoonaMediaIssue) {
    super(issue);
  }
}

function pause(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, milliseconds);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function mediaPath(id: string) {
  return "/media/" + encodeURIComponent(id);
}

/** Browser side of the existing Loona media API. Each instance owns only the peer it opened. */
export class LoonaMediaSession {
  private readonly lifetime = new AbortController();
  private state: LoonaMediaState = {
    phase: "opening",
    hasVideo: false,
    hasAudio: false,
    listening: false,
    talking: false,
  };
  private id: string | null = null;
  get connectedPeerId() {
    return this.state.phase === "connected" && this.state.hasVideo ? this.id : null;
  }
  private peer: RTCPeerConnection | null = null;
  private audioContext: AudioContext | null = null;
  private sender: RTCRtpSender | null = null;
  private silence: MediaStreamTrack | null = null;
  private microphone: MediaStream | null = null;
  private readonly remoteIce: RTCIceCandidateInit[] = [];
  private captureTimer: ReturnType<typeof setTimeout> | null = null;
  private connectionTimer: ReturnType<typeof setTimeout> | null = null;
  private holding = false;
  private talkSequence = 0;
  private listenSequence = 0;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly audio: HTMLAudioElement,
    private readonly onChange: (state: LoonaMediaState) => void,
  ) {}

  private update(patch: Partial<LoonaMediaState>) {
    if (!Object.entries(patch).some(([key, value]) => this.state[key as keyof LoonaMediaState] !== value)) return;
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }

  private get signal() {
    return this.lifetime.signal;
  }

  private request<T>(path: string, method?: string, body?: unknown) {
    return loonaRequest<T>(path, {
      method,
      body,
      signal: this.signal,
    });
  }

  private send(body: unknown) {
    if (!this.id) throw new MediaFailure("connection");
    return this.request<void>(mediaPath(this.id) + "/signal", "POST", body);
  }

  private fail(error: unknown) {
    if (this.signal.aborted) return;
    const issue = error instanceof MediaFailure ? error.issue : "connection";
    this.close(issue);
  }

  /** Invoke only from the operator's preview button. It also unlocks Web Audio. */
  async start() {
    try {
      if (typeof RTCPeerConnection === "undefined" || typeof AudioContext === "undefined") {
        throw new MediaFailure("unsupported");
      }
      this.audioContext = new AudioContext();
      void this.audioContext.resume().catch(() => undefined);
      let initial = await this.request<LoonaStatus>("/status");
      // Wait out a close in progress. Never retry a POST or replace a live peer.
      for (let poll = 0; initial.media_stopping && !initial.media && poll < 12; ++poll) {
        await pause(200, this.signal);
        initial = await this.request<LoonaStatus>("/status");
      }
      if (initial.media_stopping) throw new MediaFailure("stopping");
      if (initial.media) throw new MediaFailure("inUse");
      this.signal.throwIfAborted();
      // Once submitted, a preview may exist on the server even after the UI closes.
      const operation = await loonaRequest<LoonaOperation>("/media", { method: "POST" }).catch((error: unknown) => {
        // Older pilots omit media_stopping. A close can also race the status read.
        if (error instanceof LoonaHttpError && error.status === 409 &&
            error.message.startsWith("Loona nie potwierdziła jeszcze zamknięcia mediów.")) {
          throw new MediaFailure("stopping");
        }
        throw error;
      });
      const id = await this.waitForPeer(operation.id);
      if (this.signal.aborted) {
        this.notifyClose(id);
        return;
      }
      this.id = id;

      this.update({ phase: "connecting" });
      this.setConnectionTimeout(16000);
      await this.receiveSignals();
    } catch (error) {
      if (this.id && error instanceof LoonaHttpError && error.status === 410) {
        this.close(undefined, false);
      } else {
        this.fail(error);
      }
    }
  }

  private async waitForPeer(operationId: string) {
    const signal = AbortSignal.timeout(16000);
    const path = "/operations/" + encodeURIComponent(operationId);
    const opening = (operation: LoonaOperation) => operation.state === "sent" || operation.state === "confirmed";
    try {
      while (!signal.aborted) {
        try {
          const operation = await loonaRequest<LoonaOperation>(path, { signal });
          if (opening(operation)) {
            const status = await loonaRequest<LoonaStatus>("/status", { signal });
            if (status.media) {
              // The old operation must still own the negotiation after the status was sampled.
              const current = await loonaRequest<LoonaOperation>(path, { signal });
              if (opening(current)) return status.media.id;
              throw new MediaFailure("connection");
            }
          } else if (operation.state !== "queued") {
            throw new MediaFailure("connection");
          }
        } catch (error) {
          if (error instanceof MediaFailure || (error instanceof LoonaHttpError && error.status < 500)) throw error;
          // Retry transient failures within the same bounded cleanup window.
        }
        await pause(180, signal);
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    throw new MediaFailure("timeout");
  }

  private async receiveSignals() {
    while (!this.signal.aborted && this.id) {
      const message = await this.request<MediaEvent | null>(mediaPath(this.id) + "/events");
      if (this.signal.aborted || !message) continue;
      if (message.type === "closed") {
        this.close(undefined, false);
        return;
      }
      if (message.type === "go") {
        if (!this.peer) await this.offer();
      } else if (message.type === "answer" && this.peer) {
        await this.peer.setRemoteDescription({ type: "answer", sdp: message.sdp });
        for (const candidate of this.remoteIce.splice(0)) await this.peer.addIceCandidate(candidate);
      } else if (message.type === "ice") {
        const candidate: RTCIceCandidateInit = {
          candidate: message.candidate,
          sdpMid: message.sdpMid,
          sdpMLineIndex: message.sdpMLineIndex,
          usernameFragment: message.usernameFragment,
        };
        if (this.peer?.remoteDescription) await this.peer.addIceCandidate(candidate);
        else this.remoteIce.push(candidate);
      }
    }
  }

  private async offer() {
    const audio = this.audioContext;
    if (!audio || this.signal.aborted) return;
    const h264 = RTCRtpReceiver.getCapabilities("video")?.codecs.filter(
      (codec) => codec.mimeType.toLowerCase() === "video/h264",
    );
    if (!h264?.length) throw new MediaFailure("unsupported");

    const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: "max-bundle" });
    this.peer = peer;
    const receiver = peer.addTransceiver("video", { direction: "recvonly" });
    receiver.setCodecPreferences(h264);

    // Keep an outgoing audio track for negotiation without accessing the operator's microphone.
    const muted = audio.createMediaStreamDestination();
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.value = 0;
    oscillator.connect(gain).connect(muted);
    oscillator.start();
    this.silence = muted.stream.getAudioTracks()[0];
    this.sender = peer.addTransceiver(this.silence).sender;
    peer.createDataChannel("dataChannel", { ordered: true });

    const waiting: RTCIceCandidateInit[] = [];
    let offerSent = false;
    let sends = Promise.resolve();
    const sendCandidate = (ice: RTCIceCandidateInit) => {
      sends = sends.then(async () => {
        if (!this.signal.aborted) await this.send({ type: "ice", ice });
      }).catch((error: unknown) => this.fail(error));
    };
    peer.onicecandidate = ({ candidate }) => {
      if (!candidate) return;
      if (offerSent) sendCandidate(candidate.toJSON());
      else waiting.push(candidate.toJSON());
    };
    peer.ontrack = ({ track }) => this.attachTrack(track);
    peer.onconnectionstatechange = () => this.updateConnection(peer.connectionState);

    const proposed = await peer.createOffer();
    await peer.setLocalDescription(proposed);
    const sdp = peer.localDescription?.sdp ?? proposed.sdp;
    if (!sdp) throw new MediaFailure("connection");
    await this.send({ type: "offer", sdp });
    offerSent = true;
    for (const ice of waiting) sendCandidate(ice);
  }

  private setConnectionTimeout(milliseconds?: number) {
    if (this.connectionTimer) clearTimeout(this.connectionTimer);
    this.connectionTimer = milliseconds
      ? setTimeout(() => this.close("timeout"), milliseconds)
      : null;
  }

  private updateConnection(state: RTCPeerConnectionState) {
    if (this.signal.aborted) return;
    if (state === "connected") {
      this.setConnectionTimeout();
      this.update({ phase: "connected" });
      void this.send({ type: "connected" }).catch((error: unknown) => this.fail(error));
    } else if (state === "disconnected") {
      this.stopTalking();
      this.update({ phase: "reconnecting" });
      this.setConnectionTimeout(8000);
    } else if (state === "failed" || state === "closed") {
      this.close("connection");
    }
  }

  private attachTrack(track: MediaStreamTrack) {
    if (this.signal.aborted) return;
    if (track.kind === "video") {
      this.video.srcObject = new MediaStream([track]);
      this.captureFrames();
    } else if (track.kind === "audio") {
      this.audio.srcObject = new MediaStream([track]);
      this.update({ hasAudio: true });
      track.addEventListener("ended", () => {
        if (this.signal.aborted) return;
        this.audio.pause();
        this.update({ hasAudio: false, listening: false });
      }, { once: true });
    }
  }

  private captureFrames() {
    if (this.captureTimer) return;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    let lastTimestamp = -1;
    let lastFrame = 0;

    const capture = async () => {
      if (this.signal.aborted || !this.id) return;
      const { videoWidth: width, videoHeight: height, currentTime, readyState } = this.video;
      try {
        if (readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && width && height && currentTime !== lastTimestamp) {
          lastTimestamp = currentTime;
          lastFrame = performance.now();
          this.update({ hasVideo: true });
          if (context) {
            if (canvas.width !== width || canvas.height !== height) {
              canvas.width = width;
              canvas.height = height;
            }
            context.drawImage(this.video, 0, 0);
            const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
            if (jpeg && !this.signal.aborted) {
              const response = await fetch(LOONA_API_PREFIX + mediaPath(this.id) + "/frame", {
                method: "POST",
                credentials: "same-origin",
                body: jpeg,
                signal: AbortSignal.any([this.signal, AbortSignal.timeout(3000)]),
              });
              if (response.status === 410) {
                this.close(undefined, false);
                return;
              }
            }
          }
        } else if (lastFrame && performance.now() - lastFrame >= 2500) {
          this.update({ hasVideo: false });
        }
      } catch {
        // Auxiliary JPEG publication is independent of the direct WebRTC preview.
      } finally {
        if (!this.signal.aborted) this.captureTimer = setTimeout(() => void capture(), 120);
      }
    };

    this.captureTimer = setTimeout(() => void capture(), 0);
  }

  async toggleListening() {
    if (!this.state.hasAudio || this.signal.aborted) return;
    const listening = !this.state.listening;
    const sequence = ++this.listenSequence;
    this.update({ listening, issue: undefined });
    this.audio.muted = this.holding || !listening;
    if (!listening) {
      this.audio.pause();
      return;
    }
    try {
      await this.audio.play();
    } catch {
      if (sequence === this.listenSequence && !this.signal.aborted) {
        this.audio.muted = true;
        this.update({ listening: false, issue: "listening" });
      }
    }
  }

  async startTalking() {
    if (this.holding || this.state.phase !== "connected" || !this.sender || this.signal.aborted) return;
    this.holding = true;
    this.audio.muted = true;
    const sequence = ++this.talkSequence;
    this.update({ issue: undefined });
    try {
      const source = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      const track = source.getAudioTracks()[0];
      if (!track || !this.holding || sequence !== this.talkSequence || this.signal.aborted) {
        source.getTracks().forEach((item) => item.stop());
        if (!track) throw new MediaFailure("microphone");
        return;
      }
      this.microphone = source;
      track.addEventListener("ended", () => this.stopTalking(), { once: true });
      await this.sender.replaceTrack(track);
      if (this.holding && sequence === this.talkSequence && !this.signal.aborted) {
        this.update({ talking: true });
      }
    } catch {
      if (sequence === this.talkSequence && !this.signal.aborted) {
        this.stopTalking();
        this.update({ issue: "microphone" });
      }
    }
  }

  stopTalking() {
    if (!this.holding) return;
    this.holding = false;
    ++this.talkSequence;
    this.microphone?.getTracks().forEach((track) => track.stop());
    this.microphone = null;
    if (this.silence && !this.signal.aborted) {
      void this.sender?.replaceTrack(this.silence).catch(() => undefined);
    }
    this.audio.muted = !this.state.listening;
    this.update({ talking: false });
  }

  close(issue?: LoonaMediaIssue, notify = true) {
    if (this.signal.aborted) return;
    this.lifetime.abort();
    this.setConnectionTimeout();
    if (this.captureTimer) clearTimeout(this.captureTimer);
    this.stopTalking();
    const id = this.id;
    this.id = null;
    this.peer?.close();
    this.silence?.stop();
    void this.audioContext?.close().catch(() => undefined);
    this.audio.pause();
    this.audio.srcObject = null;
    this.video.srcObject = null;
    this.update({ phase: "closed", hasVideo: false, hasAudio: false, listening: false, talking: false, issue });
    if (id && notify) this.notifyClose(id);
  }

  private notifyClose(id: string) {
    const url = LOONA_API_PREFIX + mediaPath(id);
    void fetch(url, {
      method: "DELETE", credentials: "same-origin", keepalive: true,
    }).then((response) => {
      if (response.ok || response.status === 410) return;
      return fetch(url + "/signal", {
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "closed" }),
      });
    }).catch(() => undefined);
  }
}
