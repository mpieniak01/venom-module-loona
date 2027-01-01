"use client";

import { Headphones, Maximize, Mic, SlidersHorizontal, Video, VideoOff } from "lucide-react";
import Image from "next/image";
import React, { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { VisionOverlay } from "@/lib/optional-modules/vision";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import { LoonaMediaSession, type LoonaMediaState } from "../lib/loona-webrtc";
import type { CameraFrame } from "../lib/use-loona-stick";
import styles from "./loona-media.module.css";

const labels = {
  pl: {
    title: "Kamera i audio", camera: "Kamera", live: "Na żywo", speaker: "Odsłuch", ptt: "Trzymaj i mów", expand: "Pełny ekran", settings: "Ustawienia",
    video: "Obraz z kamery Loony",
    start: "Uruchom podgląd",
    stop: "Zamknij podgląd",
    listen: "Odsłuch Loony",
    talk: "Przytrzymaj, aby mówić",
    talking: "Mikrofon nadaje do Loony.",
    off: "Wyłączone",
    needPilot: "Otwórz sesję pilota, aby uruchomić podgląd.",
    ready: "Podgląd kamery jest wyłączony.",
    opening: "Otwieranie podglądu…",
    connecting: "Łączenie obrazu i dźwięku…",
    awaiting: "Oczekiwanie na obraz…",
    connected: "Połączono",
    reconnecting: "Odzyskiwanie połączenia…",
    inUse: "Podgląd działa w innym widoku.",
    stopping: "Loona nie potwierdziła zamknięcia poprzedniego podglądu. Poczekaj na potwierdzenie.",
    unsupported: "Ta przeglądarka nie obsługuje podglądu H.264 przez WebRTC.",
    timeout: "Przekroczono czas łączenia z kamerą.",
    connection: "Sesja audio i wideo została przerwana.",
    microphone: "Mikrofon niedostępny. Sprawdź uprawnienia przeglądarki.",
    listening: "Odsłuch niedostępny. Sprawdź ustawienia dźwięku przeglądarki.",
  },
  en: {
    title: "Camera and audio", camera: "Camera", live: "Live", speaker: "Listen", ptt: "Hold to talk", expand: "Full screen", settings: "Settings",
    video: "Video from Loona’s camera",
    start: "Start preview",
    stop: "Close preview",
    listen: "Listen to Loona",
    talk: "Hold to talk",
    talking: "Microphone is transmitting to Loona.",
    off: "Off",
    needPilot: "Open the pilot session to start the preview.",
    ready: "Camera preview is off.",
    opening: "Starting preview…",
    connecting: "Connecting video and audio…",
    awaiting: "Waiting for video…",
    connected: "Connected",
    reconnecting: "Reconnecting…",
    inUse: "Preview is active in another view.",
    stopping: "Waiting for Loona to confirm the previous preview has closed.",
    unsupported: "This browser does not support H.264 preview over WebRTC.",
    timeout: "The camera connection timed out.",
    connection: "The audio and video session ended unexpectedly.",
    microphone: "Microphone unavailable. Check your browser permissions.",
    listening: "Listening unavailable. Check your browser’s sound settings.",
  },
  de: {
    title: "Kamera und Audio", camera: "Kamera", live: "Live", speaker: "Zuhören", ptt: "Halten zum Sprechen", expand: "Vollbild", settings: "Einstellungen",
    video: "Bild von Loonas Kamera",
    start: "Vorschau starten",
    stop: "Vorschau schließen",
    listen: "Loona anhören",
    talk: "Zum Sprechen gedrückt halten",
    talking: "Das Mikrofon überträgt an Loona.",
    off: "Aus",
    needPilot: "Öffne die Steuerungssitzung, um die Vorschau zu starten.",
    ready: "Die Kameravorschau ist ausgeschaltet.",
    opening: "Vorschau wird gestartet…",
    connecting: "Video und Audio werden verbunden…",
    awaiting: "Warte auf das Kamerabild…",
    connected: "Verbunden",
    reconnecting: "Verbindung wird wiederhergestellt…",
    inUse: "Die Vorschau ist in einer anderen Ansicht aktiv.",
    stopping: "Loona hat das Ende der letzten Vorschau noch nicht bestätigt.",
    unsupported: "Dieser Browser unterstützt keine H.264-Vorschau über WebRTC.",
    timeout: "Zeitüberschreitung beim Verbinden mit der Kamera.",
    connection: "Die Audio- und Videositzung wurde unerwartet beendet.",
    microphone: "Mikrofon nicht verfügbar. Prüfe die Browserberechtigungen.",
    listening: "Wiedergabe nicht verfügbar. Prüfe die Audioeinstellungen des Browsers.",
  },
} as const;

const disconnected: LoonaMediaState = {
  phase: "closed",
  hasVideo: false,
  hasAudio: false,
  listening: false,
  talking: false,
};

export function LoonaMedia({ batteryOverlay, active, displaying, previewRecoveryPending, resumePreview, language, sharedMedia, cameraDeviceId, videoOnly = false, onFrame, onSettings, onReserve, reserveLabel, visible = true, driving = false }: {
  batteryOverlay: ReactNode;
  active: boolean;
  displaying: boolean;
  resumePreview: number;
  previewRecoveryPending: boolean;
  language: keyof typeof labels;
  sharedMedia?: { id: string; phase: string; frame_age_seconds: number | null } | null;
  cameraDeviceId?: string;
  videoOnly?: boolean;
  onFrame?: (frame: CameraFrame | null) => void;
  onSettings?: () => void;
  onReserve?: () => Promise<void>;
  reserveLabel?: string;
  visible?: boolean;
  driving?: boolean;
}) {
  const t = labels[language];
  const preview = useRef<HTMLDivElement>(null);
  const sharedFrame = useRef<HTMLImageElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const audio = useRef<HTMLAudioElement>(null);
  const session = useRef<LoonaMediaSession | null>(null);
  const hadPreview = useRef(false);
  const previewRequested = useRef(false);
  const [visionEnabled, setVisionEnabled] = useState(false);
  const [sharedRetry, setSharedRetry] = useState<{ peer: string; count: number }>();

  const [state, setState] = useState<LoonaMediaState>(disconnected);
  const open = state.phase !== "closed";

  useEffect(() => {
    if (!visible || videoOnly) session.current?.stopTalking();
  }, [visible, videoOnly]);

  useEffect(() => {
    const element = video.current;
    const peer = session.current?.connectedPeerId;
    if (!onFrame || !visible || videoOnly || !active || !peer || !element?.requestVideoFrameCallback) return;
    let expiry: ReturnType<typeof setTimeout>;
    let callback = element.requestVideoFrameCallback(report);
    function report(time: number, metadata: VideoFrameCallbackMetadata) {
      if (!element || !peer || session.current?.connectedPeerId !== peer) return;
      if (metadata.presentedFrames > 0) {
        clearTimeout(expiry);
        onFrame?.({ media: peer, time, frame: metadata.presentedFrames });
        expiry = setTimeout(() => onFrame?.(null), 280);
      }
      callback = element.requestVideoFrameCallback(report);
    }
    return () => {
      clearTimeout(expiry);
      element.cancelVideoFrameCallback(callback);
      onFrame(null);
    };
  }, [active, onFrame, visible, videoOnly, state.phase, state.hasVideo]);

  useEffect(() => {
    function releaseMicrophone() {
      session.current?.stopTalking();
    }
    function onVisibilityChange() {
      if (document.hidden) releaseMicrophone();
    }
    function closeSession() {
      const current = session.current;
      session.current = null;
      current?.close();
    }

    window.addEventListener("blur", releaseMicrophone);
    function onPageHide() {
      session.current?.close();
    }
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", releaseMicrophone);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      closeSession();
    };
  }, []);

  const startPreview = useCallback(() => {
    if (session.current || !video.current || !audio.current) return;
    const next = new LoonaMediaSession(video.current, audio.current, (value) => {
      if (session.current !== next) return;
      if (value.phase === "closed") session.current = null;
      setState(value);
    });
    session.current = next;
    previewRequested.current = true;
    setState({ ...disconnected, phase: "opening" });
    void next.start();
  }, []);

  useEffect(() => {
    if (displaying) hadPreview.current ||= previewRequested.current;
    if (!active) session.current?.close(undefined, !displaying);
    if (displaying || previewRecoveryPending) return;

    if (!active) {
      hadPreview.current = false;
      previewRequested.current = false;
      return;
    }
    const reopen = hadPreview.current && !sharedMedia;
    hadPreview.current = false;
    if (reopen) {
      const timer = setTimeout(() => {
        session.current?.close(undefined, false);
        startPreview();
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [active, displaying, previewRecoveryPending, resumePreview, sharedMedia, startPreview]);

  function togglePreview() {
    if (session.current) {
      previewRequested.current = false;
      hadPreview.current = false;
      session.current.close();
    } else if (sharedMedia) {
      setSharedRetry(previous => ({ peer: sharedMedia.id, count: (previous?.peer === sharedMedia.id ? previous.count : 0) + 1 }));
    } else if (active) startPreview();
  }

  const retryCount = sharedRetry && sharedRetry.peer === sharedMedia?.id ? sharedRetry.count : 0;
  const sharedExhausted = retryCount % 4 === 3;
  const sharedImage = active && !open && !sharedExhausted && sharedMedia?.phase === "connected" &&
    sharedMedia.frame_age_seconds !== null && sharedMedia.frame_age_seconds < 2.5
    ? "/api/loona/v1/media/" + encodeURIComponent(sharedMedia.id) + "/stream.mjpg?attempt=" + retryCount : null;
  const stateText = sharedImage ? t.connected : state.phase === "closed" ? t.off
    : state.phase === "connected" && !state.hasVideo ? t.awaiting
    : t[state.phase];
  const emptyText = open ? stateText : sharedMedia ? t.inUse : active ? t.ready : t.needPilot;
  const tone = (sharedImage || (state.phase === "connected" && state.hasVideo)) ? "success" : open ? "warning" : "neutral";

  return (
    <div className={styles.media} role="group" aria-label={t.title}>
      <div className={styles.preview} ref={preview}>
        <div className={styles.indicators}>
          <Badge className={styles.status} tone={tone} role="status" data-live={tone === "success"} title={stateText}>
            {tone === "success" ? t.live : stateText}
          </Badge>
          {batteryOverlay}
        </div>
        <Button size="sm" variant="secondary" icon className={styles.expand} disabled={driving}
          aria-label={t.expand} title={t.expand} onClick={() => {
            if (document.fullscreenElement === preview.current) void document.exitFullscreen();
            else if (preview.current?.requestFullscreen) void preview.current.requestFullscreen().catch(() => undefined);
            else window.open("?preview=1", "_blank", "noopener");
          }}><Maximize size={20} aria-hidden="true" /></Button>
        <video ref={video} className={styles.video} autoPlay playsInline muted aria-label={t.video} />
        {sharedImage && sharedMedia && <Image ref={sharedFrame} src={sharedImage} alt={t.video} fill unoptimized className={styles.video}
          onError={() => setSharedRetry({ peer: sharedMedia.id, count: retryCount + 1 })} />}
        <VisionOverlay
          key={sharedImage ?? "webrtc"}
          source="loona"
          deviceId={cameraDeviceId}
          transportEpoch={sharedMedia?.phase === "connected" ? sharedMedia.id : undefined}
          active={Boolean(sharedImage) || (active && open && state.phase === "connected" && state.hasVideo)}
          getFrame={() => sharedImage ? sharedFrame.current : video.current}
          initialEnabled={visionEnabled}
          onEnabledChange={setVisionEnabled}
        />
        {!state.hasVideo && !sharedImage && (
          <div className={styles.placeholder}>
            <VideoOff size={28} aria-hidden="true" />
            <p>{emptyText}</p>
            {onReserve && <Button size="sm" onClick={() => void onReserve()}>{reserveLabel}</Button>}
            {active && !open && !sharedMedia && <Button size="sm" disabled={displaying}
              onClick={togglePreview}>{t.start}</Button>}
          </div>
        )}
        {(state.talking || state.issue) && (
          <div className={styles.overlay}>
            {state.talking && <p className={styles.talking} role="status">{t.talking}</p>}
            {state.issue && <p className={styles.issue} role="alert">{t[state.issue]}</p>}
          </div>
        )}
      </div>
      <audio ref={audio} muted />
      <div className={styles.controls}>
        <Button size="sm" variant="secondary" onClick={togglePreview} aria-pressed={open}
          title={open ? t.stop : t.start} aria-label={open ? t.stop : t.start} disabled={driving || displaying || Boolean(sharedMedia && !open && !sharedExhausted) || (!active && !open)}>
          <Video size={18} aria-hidden="true" />
          <span className={videoOnly ? undefined : styles.wide}>{videoOnly ? (open ? t.stop : t.start) : t.camera}</span>
        </Button>
        {!videoOnly && <><Button
          size="sm"
          variant={state.listening ? "primary" : "secondary"}
          disabled={displaying || !state.hasAudio}
          title={t.listen} aria-label={t.listen} aria-pressed={state.listening}
          onClick={() => void session.current?.toggleListening()}
        >
          <Headphones size={18} aria-hidden="true" /><span className={styles.speaker}>{t.speaker}</span>
        </Button>
        <Button
          size="sm"
          variant={state.talking ? "primary" : "secondary"}
          className={styles.pushToTalk}
          disabled={displaying || state.phase !== "connected"}
          title={t.talk} aria-label={t.talk} aria-pressed={state.talking}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            void session.current?.startTalking();
          }}
          onPointerUp={() => session.current?.stopTalking()}
          onPointerCancel={() => session.current?.stopTalking()}
          onLostPointerCapture={() => session.current?.stopTalking()}
          onBlur={() => session.current?.stopTalking()}
          onKeyDown={(event) => {
            if (event.key !== " " && event.key !== "Enter") return;
            event.preventDefault();
            if (!event.repeat) void session.current?.startTalking();
          }}
          onKeyUp={(event) => {
            if (event.key !== " " && event.key !== "Enter") return;
            event.preventDefault();
            session.current?.stopTalking();
          }}
        >
          <Mic size={18} aria-hidden="true" /><span className={styles.wide}>{t.talk}</span>
          <span className={styles.compact}>{t.ptt}</span>
        </Button>
        {onSettings && <Button size="sm" variant="secondary" icon title={t.settings} aria-label={t.settings}
          onClick={onSettings}><SlidersHorizontal size={18} aria-hidden="true" /></Button>}</>}
      </div>

    </div>
  );
}
