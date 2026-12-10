"use client";

import { Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Bot, Download, RefreshCw, Square } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/lib/i18n";
import { ControlSlider } from "./components/control-slider";
import { LoonaMedia } from "./components/loona-media";
import { LoonaProgramming } from "./components/loona-programming";
import type { LoonaPoseAxis, LoonaStatus } from "./lib/loona-api";
import { displayUpload } from "./lib/loona-api";
import { loonaLabels, type LoonaLabels } from "./lib/loona-labels";
import { useLoona } from "./lib/use-loona";
import styles from "./loona.module.css";

const directions = [
  ["forward", ArrowUp, styles.forward],
  ["left", ArrowLeft, styles.left],
  ["backward", ArrowDown, styles.backward],
  ["right", ArrowRight, styles.right],
] as const;

const poseAxes = ["head", "left-ear", "right-ear"] as const satisfies readonly LoonaPoseAxis[];

const phaseLabel = {
  idle: "idle",
  reading: "reading",
  connecting: "connecting",
  active: "active",
  "dance-starting": "danceStarting",
  dancing: "dancing",
} as const;

function Panel({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className={styles.panel}>
      <div className={styles.panelHeader}>
        <h2 className={styles.panelTitle}>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function timeLabel(value: string, language: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleTimeString(language);
}

function Telemetry({ status, language, labels }: {
  status: LoonaStatus | null;
  language: string;
  labels: LoonaLabels;
}) {
  const reading = status?.readings;
  const timestamp = reading ? `${labels.lastReading} · ${timeLabel(reading.time, language)}` : labels.noReadings;
  const mode = status?.mode ?? reading?.mode;
  const posture = status?.posture ?? reading?.posture;
  const metrics = [
    [labels.battery, reading?.battery == null ? "—" : `${reading.battery}%`],
    [labels.firmware, reading?.firmware ?? "—"],
    [labels.volume, reading?.volume ?? "—"],
    [labels.mode, mode === 1000 ? "Pilot" : mode ?? "—"],
    [labels.posture, posture === 40000 ? labels.folded : posture === 50000 ? labels.upright : "—"],
  ] as const;

  return (
    <Panel title={labels.telemetry} action={
      <span className={styles.muted} title={timestamp}>{timestamp}</span>
    }>
      <dl className={styles.metrics}>
        {metrics.map(([label, value]) => (
          <div className={styles.metric} key={label}>
            <dt>{label}</dt>
            <dd title={String(value)}>{value}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  );
}

function Journal({ labels, language, events, disabled, addNote }: {
  labels: LoonaLabels;
  language: string;
  events: LoonaStatus["events"];
  disabled: boolean;
  addNote: (text: string) => Promise<boolean>;
}) {
  const [note, setNote] = useState("");

  function download() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(events, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "loona-journal.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 500);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = note.trim();
    if (!disabled && text && await addNote(text)) setNote(current => current === note ? "" : current);
  }

  return (
    <Panel title={labels.journal} action={
      <Button variant="secondary" size="sm" onClick={download} disabled={!events.length}>
        <Download size={15} aria-hidden="true" />{labels.download}
      </Button>
    }>
      <form className={styles.note} onSubmit={submit}>
        <label htmlFor="loona-note" className={styles.field}>
          <span>{labels.note}</span>
          <input id="loona-note" className={styles.fieldControl} value={note}
            maxLength={280} onChange={event => setNote(event.target.value)} />
        </label>
        <Button type="submit" variant="secondary" size="sm" disabled={disabled || !note.trim()}>{labels.saveNote}</Button>
      </form>
      {!events.length ? <p className={styles.empty}>{labels.noEvents}</p> : (
        <ol className={styles.events}>
          {events.slice().reverse().map(event => (
            <li key={event.id}>
              <time dateTime={event.time}>{timeLabel(event.time, language)}</time>
              <span>{event.message}</span>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}

export default function LoonaPage() {
  return <Suspense fallback={null}><LoonaView /></Suspense>;
}

function LoonaView() {
  const previewOnly = useSearchParams().get("preview") === "1";
  return previewOnly ? <LoonaPreview /> : <LoonaPilot />;
}

function LoonaPreview() {
  const { language } = useLanguage();
  const { connected, status, reservation, displaying, previewRecoveryPending, resumePreview } = useLoona(loonaLabels[language]);
  const active = connected && reservation?.phase === "reserved" && status?.phase === "active" && status.mode === 1000;
  return <section data-loona-camera-only>
    <style>{`
      [data-console-body]:has([data-loona-camera-only]) > :not([data-console-column]),
      [data-console-column]:has([data-loona-camera-only]) > :not([data-console-main]) {
        display: none;
      }
      [data-console-column]:has([data-loona-camera-only]),
      [data-console-main]:has([data-loona-camera-only]) {
        padding: 0;
      }
    `}</style>
    <LoonaMedia language={language} active={active} displaying={displaying}
      previewRecoveryPending={previewRecoveryPending || Boolean(status?.busy)} resumePreview={resumePreview} sharedMedia={status?.media} videoOnly />
  </section>;
}

function LoonaPilot() {
  const { language } = useLanguage();
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = page.current;
    const main = element?.closest("main");
    const shell = main?.parentElement;
    if (!element || !main || !shell) return;

    let observed: Element | null = null;
    const resize = new ResizeObserver(update);
    const layout = new MutationObserver(update);

    function update() {
      if (!element || !main) return;
      let topBar = main.previousElementSibling;
      while (topBar && !["sticky", "fixed"].includes(getComputedStyle(topBar).position)) {
        topBar = topBar.previousElementSibling;
      }
      if (topBar !== observed) {
        if (observed) resize.unobserve(observed);
        if (topBar) resize.observe(topBar);
        observed = topBar;
      }
      const top = topBar ? Math.max(0, Number.parseFloat(getComputedStyle(topBar).top) || 0) : 0;
      const height = topBar?.getBoundingClientRect().height ?? 0;
      element.style.setProperty("--loona-toolbar-top", (top + height + 8) + "px");
    }

    layout.observe(shell, { childList: true });
    update();
    window.addEventListener("resize", update);
    return () => {
      resize.disconnect();
      layout.disconnect();
      window.removeEventListener("resize", update);
      element.style.removeProperty("--loona-toolbar-top");
    };
  }, []);
  const labels = loonaLabels[language];
  const {
    configured, status, reservation, capabilities, loading, busy, ownsSession, checkingSession, connected, error, operation,
    readStatus, openPilot, closePilot, move, action, setPose, setBrightness, show, showFile, stop, addNote,
    displaying, previewRecoveryPending, resumePreview,
  } = useLoona(labels);
  const [readyFor, setReadyFor] = useState<number | null>(null);
  const [programming, setProgramming] = useState(false);
  const tabNames = { pl: ["Pilot", "Programowanie"], en: ["Pilot", "Programming"], de: ["Pilot", "Programmierung"] }[language];
  const [selectedShow, setSelectedShow] = useState<number>();
  const [displayFile, setDisplayFile] = useState<File>();
  const [displayFailed, setDisplayFailed] = useState(false);
  const validDisplayFile = displayFile ? displayUpload(displayFile) !== null : false;
  const phase = status?.phase;
  const canOpen = connected && configured === true && phase === "idle" && !busy &&
    (reservation?.phase === "available" || reservation?.phase === "lost");
  const canClose = connected && !busy && !reservation?.program_running && (reservation?.phase === "reserved" || reservation?.phase === "reserving" ||
    (ownsSession && phase !== "idle" && phase !== "reading"));
  const canStop = connected && Boolean(phase && phase !== "idle" && phase !== "reading");
  const pilotActive = connected && reservation?.phase === "reserved" && phase === "active" && status?.mode === 1000;
  const ready = pilotActive && !reservation.program_running && readyFor === reservation.generation;
  const folded = status?.posture === 40000;
  const canAct = pilotActive && ready && !busy;
  const canDisplay = pilotActive && !reservation.program_running && !busy && !status?.busy;
  const showNumber = capabilities?.shows.find(number => number === selectedShow) ?? capabilities?.shows[0];
  const canRead = connected && configured === true && (phase === "idle" || pilotActive) && !busy;
  const connectionText = loading ? labels.loading : configured === false ? labels.notConfigured :
    !connected || !phase ? labels.panelUnavailable :
    reservation?.phase === "lost" ? labels.reservationLost :
    reservation?.phase === "reserving" ? labels.reserving :
    reservation?.phase === "releasing" ? labels.releasing :
    reservation?.phase === "reserved" ? labels.reserved :
    checkingSession && phase !== "idle" ? labels.checkingSession :
    phase === "active" && !ownsSession ? labels.otherSession : labels[phaseLabel[phase]];
  const connectionTone = loading ? "neutral" :
    configured === false ? "warning" : !connected ? "danger" : pilotActive ? "success" : "neutral";

  useEffect(() => {
    const disarm = () => { if (document.hidden) setReadyFor(null); };
    document.addEventListener("visibilitychange", disarm);
    return () => document.removeEventListener("visibilitychange", disarm);
  }, []);

  useEffect(() => {
    if (!canStop) return;
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.repeat) {
        setReadyFor(null);
        void stop();
      }
    }
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [canStop, stop]);

  return (
    <div className={styles.page} ref={page}>
      <header className={styles.header}>
        <div className={styles.brand}>
          <span className={styles.brandIcon}><Bot size={23} aria-hidden="true" /></span>
          <h1>{labels.title}</h1>
          <Badge className={styles.pill} tone={connectionTone} role="status" title={connectionText}>{connectionText}</Badge>
        </div>
        <div className={styles.toolbar}>
          <Button size="sm" variant="secondary" disabled={!canRead} onClick={() => void readStatus()}>
            <RefreshCw size={16} aria-hidden="true" />{labels.refresh}
          </Button>
          {canClose ? (
            <Button size="sm" variant="secondary" title={labels.closeHint} onClick={() => { setReadyFor(null); void closePilot(); }}>
              {labels.close}
            </Button>
          ) : (
            <Button size="sm" disabled={!canOpen} onClick={() => { setReadyFor(null); void openPilot(); }}>{labels.open}</Button>
          )}
          <Button size="sm" variant="danger" className={styles.stop} disabled={!canStop}
            title={labels.stopHint} aria-keyshortcuts="Escape" onClick={() => { setReadyFor(null); void stop(); }}>
            <Square size={15} aria-hidden="true" />{labels.stop}
          </Button>
        </div>
      </header>

      <nav className="flex gap-2" aria-label={labels.title}>
        {tabNames.map((name, index) => <Button key={name} size="sm" variant={programming === Boolean(index) ? "secondary" : "ghost"}
          aria-pressed={programming === Boolean(index)} onClick={() => { setReadyFor(null); setProgramming(Boolean(index)); }}>
          {name}
        </Button>)}
      </nav>
      <div className={styles.grid}>
        <div className={styles.stack}>
          <section className={styles.panel}><LoonaMedia active={pilotActive} displaying={displaying} previewRecoveryPending={previewRecoveryPending || Boolean(status?.busy)} resumePreview={resumePreview} sharedMedia={status?.media} language={language} videoOnly={programming} /></section>
          <Telemetry status={status} language={language} labels={labels} />
        </div>
        <section className={styles.panel} hidden={!programming}>
          <LoonaProgramming language={language} active={programming}
            generation={pilotActive ? reservation.generation : undefined} />
        </section>
        {!programming && <div className={styles.stack}>
          <Panel title={labels.controls} action={
            <Badge className={styles.pill} tone={canAct ? "success" : "neutral"}>
              {status?.drive_state === "moving" ? labels.moving :
                status?.drive_state === "stop_sent" ? labels.stopSent : labels.driveUnknown}
            </Badge>
          }>
            <label className={styles.ready}>
              <input type="checkbox" checked={ready} disabled={reservation?.program_running} onChange={event => setReadyFor(event.target.checked ? reservation?.generation ?? null : null)} />
              <span>{labels.ready}</span>
            </label>
            <div className={styles.pad} role="group" aria-label={labels.directions}>
              {directions.map(([direction, Icon, cell]) => (
                <button key={direction} type="button" className={`${styles.arrow} ${cell}`}
                  disabled={!canAct || folded || !capabilities?.movements.includes(direction)}
                  onClick={() => void move(direction, ready)}>
                  <Icon size={24} aria-hidden="true" />
                  <span>{labels[direction]}</span>
                </button>
              ))}
            </div>
          </Panel>

          {(capabilities?.pose || capabilities?.brightness) && (
            <Panel title={labels.poseControls}>
              <div className={styles.poseControls}>
                {poseAxes.map(axis => {
                  const limits = capabilities.pose?.[axis];
                  if (!limits) return null;
                  const value = status?.pose?.[axis] ?? limits.home;
                  return <ControlSlider key={axis} label={labels[axis]} limits={limits}
                    confirmed={value} disabled={!pilotActive || !ready || folded} busy={busy} className={styles.range}
                    submit={position => setPose(axis, position, ready)} />;
                })}
                {capabilities.brightness && (
                  <ControlSlider key="brightness" label={labels.brightness} limits={capabilities.brightness}
                    confirmed={status?.readings?.brightness ?? null} disabled={!pilotActive || reservation?.program_running === true} busy={busy} className={styles.range}
                    submit={setBrightness} />
                )}
              </div>
            </Panel>
          )}

          {capabilities?.blockly_display && (
            <Panel title={labels.displayTitle}>
              <form className={styles.displayForm} onSubmit={event => {
                event.preventDefault();
                if (displayFile && validDisplayFile && canDisplay) {
                  setDisplayFailed(false);
                  void showFile(displayFile).then(success => setDisplayFailed(!success));
                }
              }}>
                <label className={styles.field}>
                  <span>{labels.displayFile}</span>
                  <input className={styles.fieldControl} type="file" accept=".jpg,.jpeg,.mp4"
                    disabled={!canDisplay} onChange={event => {
                      setDisplayFailed(false);
                      setDisplayFile(event.currentTarget.files?.[0]);
                    }} />
                </label>
                <Button size="sm" type="submit" disabled={!validDisplayFile || !canDisplay}>
                  {displaying ? labels.displaySending : labels.displaySubmit}
                </Button>
              </form>
              <div className={styles.displayFeedback}>
                {!pilotActive && !displaying && <p>{labels.displayRequiresPilot}</p>}
                {pilotActive && !canDisplay && !displaying && <p>{labels.displayBusy}</p>}
                {displayFile && !validDisplayFile && <p className={styles.error} role="alert">{labels.displayInvalid}</p>}
                {displayFailed && <p className={styles.error} role="alert">{error ?? labels.displayFailed}</p>}
              </div>
            </Panel>
          )}

          <Panel title={labels.actions}>
            <div className={styles.actions}>
              <Button size="sm" variant="secondary" disabled={!canAct || !folded} onClick={() => void action("stand", ready)}>
                {labels.stand}
              </Button>
              {capabilities?.actions.map(({ id }) => (
                <Button key={id} size="sm" variant="secondary" disabled={!canAct || folded}
                  onClick={() => void action(id, ready)}>{labels[id]}</Button>
              ))}
            </div>
            <div className={styles.show}>
              <label className={styles.field}>
                <span>{labels.showNumber}</span>
                <select className={styles.fieldControl} value={showNumber ?? ""}
                  disabled={!canOpen || showNumber === undefined}
                  onChange={event => setSelectedShow(Number(event.target.value))}>
                  {capabilities?.shows.map(number => <option key={number} value={number}>{number}</option>)}
                </select>
              </label>
              <Button size="sm" variant="secondary" disabled={!canOpen || showNumber === undefined}
                onClick={() => { if (showNumber !== undefined && window.confirm(labels.showConfirm)) void show(showNumber, true); }}>
                {labels.show}
              </Button>
            </div>
          </Panel>
        </div>}
      </div>
      <Journal labels={labels} language={language} events={status?.events ?? []}
        disabled={!connected || configured !== true || busy} addNote={addNote} />
      <div className={styles.activity}>
        {configured === false && <p className={styles.notice}>{labels.setupHint}</p>}
        {error && <p className={styles.error} role="alert">{error}</p>}
        {operation?.detail && operation.state !== "failed" && (
          <p className={styles.notice} role="status"><strong>{labels.insight}</strong> · {operation.detail}</p>
        )}
      </div>
    </div>
  );
}
