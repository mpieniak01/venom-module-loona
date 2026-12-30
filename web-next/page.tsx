"use client";

import { Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { Bot, Download, RefreshCw, Square } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLanguage } from "@/lib/i18n";
import { ControlSlider } from "./components/control-slider";
import { DirectionPad } from "./components/direction-pad";
import { LoonaMedia } from "./components/loona-media";
import { LoonaSettings } from "./components/loona-settings";
import { LoonaProgramming } from "./components/loona-programming";
import type { LoonaPoseAxis, LoonaStatus } from "./lib/loona-api";
import { displayUpload } from "./lib/loona-api";
import { loonaLabels, type LoonaLabels } from "./lib/loona-labels";
import { useLoona } from "./lib/use-loona";
import styles from "./loona.module.css";

const directionPadStyles = {
  pad: styles.pad,
  arrow: styles.arrow,
  forward: styles.forward,
  backward: styles.backward,
  left: styles.left,
  right: styles.right,
};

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
  const [expanded, setExpanded] = useState(false);
  const recentEvents = events.slice().reverse();
  const journalActions = {
    pl: ["Pokaż wszystkie", "Pokaż ostatnie"],
    en: ["Show all", "Show recent"],
    de: ["Alle anzeigen", "Letzte anzeigen"],
  }[language as "pl" | "en" | "de"];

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
          <Input id="loona-note" value={note} disabled={disabled}
            maxLength={280} onChange={event => setNote(event.target.value)} />
        </label>
        <Button type="submit" variant="secondary" size="sm" disabled={disabled || !note.trim()}>{labels.saveNote}</Button>
      </form>
      {!events.length ? <p className={styles.empty}>{labels.noEvents}</p> : (
        <ol className={styles.events}>
          {(expanded ? recentEvents : recentEvents.slice(0, 8)).map(event => (
            <li key={event.id}>
              <time dateTime={event.time}>{timeLabel(event.time, language)}</time>
              <span>{event.message}</span>
            </li>
          ))}
        </ol>
      )}
      {events.length > 8 && (
        <Button className={styles.journalToggle} size="sm" variant="ghost" aria-expanded={expanded}
          onClick={() => setExpanded(current => !current)}>
          {expanded ? journalActions[1] : journalActions[0] + " (" + events.length + ")"}
        </Button>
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
      previewRecoveryPending={previewRecoveryPending || Boolean(status?.busy)} resumePreview={resumePreview} sharedMedia={status?.media} cameraDeviceId={status?.camera_device_id} videoOnly />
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

    const header = element.querySelector("header");
    if (header) resize.observe(header);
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
    readStatus, openPilot, closePilot, move, action, setPose, setBrightness, setPrivacy, setRecharge, startCharging, cancelCharging, show, showFile, stop, addNote,
    displaying, previewRecoveryPending, resumePreview,
  } = useLoona(labels);
  const [programming, setProgramming] = useState(false);
  const tabNames = { pl: ["Pilot", "Programowanie"], en: ["Pilot", "Programming"], de: ["Pilot", "Programmierung"] }[language];
  const [selectedShow, setSelectedShow] = useState<number>();
  const [displayFile, setDisplayFile] = useState<File>();
  const [displayFailed, setDisplayFailed] = useState(false);
  const validDisplayFile = displayFile ? displayUpload(displayFile) !== null : false;
  const phase = status?.phase;
  const canOpen = connected && configured === true && phase === "idle" && !busy &&
    (reservation?.phase === "available" || reservation?.phase === "lost");
  const chargeActive = Boolean(status?.charge_cycle && ["releasing", "waiting_for_dock", "charging", "recovering"].includes(status.charge_cycle.phase));
  const canClose = connected && !chargeActive && !busy && !reservation?.program_running && (reservation?.phase === "reserved" || reservation?.phase === "reserving" ||
    (ownsSession && phase !== "idle" && phase !== "reading"));
  const canStop = connected && (chargeActive || Boolean(phase && phase !== "idle" && phase !== "reading"));
  const pilotActive = connected && reservation?.phase === "reserved" && phase === "active" && status?.mode === 1000;
  const folded = status?.posture === 40000;
  const controlsEnabled = pilotActive && !chargeActive && !reservation.program_running;
  const controlsBusy = busy || Boolean(status?.busy);
  const canAct = controlsEnabled && !controlsBusy;
  const showNumber = capabilities?.shows.find(number => number === selectedShow) ?? capabilities?.shows[0];
  const canRead = connected && configured === true && (phase === "idle" || pilotActive) && !busy && !chargeActive;
  const settingsProps = {
    styles, language, settings: status?.readings?.settings, switches: capabilities?.privacy_switches,
    enabled: canAct && status?.drive_state === "stop_sent", canRead, onRead: readStatus, onSet: setPrivacy,
    recharge: capabilities?.recharge_settings, limits: capabilities?.recharge_limits, cycle: status?.charge_cycle,
    cycleSupported: capabilities?.charging_cycle, connected, busy,
    canStart: canAct && status?.drive_state === "stop_sent" && !status.media && !status.media_stopping,
    onRecharge: setRecharge, onStart: startCharging, onCancel: cancelCharging,
  };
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
    if (!canStop) return;
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.repeat) {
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
            <Button size="sm" variant="secondary" title={labels.closeHint} onClick={() => void closePilot()}>
              {labels.close}
            </Button>
          ) : (
            <Button size="sm" disabled={!canOpen} onClick={() => void openPilot()}>{labels.open}</Button>
          )}
          <Button size="sm" variant="danger" className={styles.stop} disabled={!canStop}
            title={labels.stopHint} aria-keyshortcuts="Escape" onClick={() => void stop()}>
            <Square size={15} aria-hidden="true" />{labels.stop}
          </Button>
        </div>
      </header>

      <nav className="flex gap-2" aria-label={labels.title}>
        {tabNames.map((name, index) => <Button key={name} size="sm" variant={programming === Boolean(index) ? "secondary" : "ghost"}
          aria-pressed={programming === Boolean(index)} onClick={() => setProgramming(Boolean(index))}>
          {name}
        </Button>)}
      </nav>
      <div className={styles.grid} data-loona-workspace>
        <div className={`${styles.stack} ${styles.leftColumn}`}>
          <section className={`${styles.panel} ${styles.cameraPanel}`}><LoonaMedia active={pilotActive} displaying={displaying} previewRecoveryPending={previewRecoveryPending || Boolean(status?.busy)} resumePreview={resumePreview} sharedMedia={status?.media} cameraDeviceId={status?.camera_device_id} language={language} videoOnly={programming} /></section>
          <div className={`${styles.stack} ${styles.telemetryStack}`}>
            <Telemetry status={status} language={language} labels={labels} />
            {!programming && capabilities?.blockly_display && (
              <Panel title={labels.displayTitle}>
                <form className={styles.displayForm} onSubmit={event => {
                  event.preventDefault();
                  if (displayFile && validDisplayFile && canAct) {
                    setDisplayFailed(false);
                    void showFile(displayFile).then(success => setDisplayFailed(!success));
                  }
                }}>
                  <label className={styles.field}>
                    <span>{labels.displayFile}</span>
                    <Input type="file" accept=".jpg,.jpeg,.mp4"
                      disabled={!canAct} onChange={event => {
                        setDisplayFailed(false);
                        setDisplayFile(event.currentTarget.files?.[0]);
                      }} />
                  </label>
                  <Button size="sm" type="submit" disabled={!validDisplayFile || !canAct}>
                    {displaying ? labels.displaySending : labels.displaySubmit}
                  </Button>
                </form>
                <div className={styles.displayFeedback}>
                  {!pilotActive && !displaying && <p>{labels.displayRequiresPilot}</p>}
                  {pilotActive && !canAct && !displaying && <p>{labels.displayBusy}</p>}
                  {displayFile && !validDisplayFile && <p className={styles.error} role="alert">{labels.displayInvalid}</p>}
                  {displayFailed && <p className={styles.error} role="alert">{error ?? labels.displayFailed}</p>}
                </div>
              </Panel>
            )}

            <LoonaSettings {...settingsProps} section="interaction" />
          </div>
        </div>
        <div className={`${styles.stack} ${styles.rightColumn}`}>
          <section className={`${styles.panel} ${styles.programming}`} hidden={!programming}>
            <LoonaProgramming movementToken={status?.movement_token} language={language} active={programming} directionPadStyles={directionPadStyles}
              generation={pilotActive ? reservation.generation : undefined} />
          </section>
          {!programming && <div className={`${styles.stack} ${styles.controlStack}`}>
            <Panel title={labels.controls} action={
              <Badge className={styles.pill} tone={canAct ? "success" : "neutral"}>
                {status?.drive_state === "moving" ? labels.moving :
                  status?.drive_state === "stop_sent" ? labels.stopSent : labels.driveUnknown}
              </Badge>
            }>
              <DirectionPad label={labels.directions} labels={labels} styles={directionPadStyles}
                enabled={canAct && !folded && status?.movement_token ? capabilities?.movements ?? [] : []}
                onDirection={direction => void move(direction)} />
            </Panel>

            {(capabilities?.pose || capabilities?.brightness) && (
              <Panel title={labels.poseControls}>
                <div className={styles.poseControls}>
                  {poseAxes.map(axis => {
                    const limits = capabilities.pose?.[axis];
                    if (!limits) return null;
                    const value = status?.pose?.[axis] ?? limits.home;
                    return <ControlSlider key={axis} label={labels[axis]} limits={limits}
                      confirmed={value} disabled={!controlsEnabled || folded} busy={controlsBusy} className={styles.range}
                      submit={position => setPose(axis, position)} />;
                  })}
                  {capabilities.brightness && (
                    <ControlSlider key="brightness" label={labels.brightness} limits={capabilities.brightness}
                      confirmed={status?.readings?.brightness ?? null} disabled={!controlsEnabled} busy={controlsBusy} className={styles.range}
                      submit={setBrightness} />
                  )}
                </div>
              </Panel>
            )}

            <Panel title={labels.actions}>
              <div className={styles.actions}>
                <Button size="sm" variant="secondary" disabled={!canAct || !folded} onClick={() => void action("stand")}>
                  {labels.stand}
                </Button>
                {capabilities?.actions.map(({ id }) => (
                  <Button key={id} size="sm" variant="secondary" disabled={!canAct || folded}
                    onClick={() => void action(id)}>{labels[id]}</Button>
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
          <div className={styles.chargingStack}><LoonaSettings {...settingsProps} section="charging" /></div>
          <div className={styles.journalStack}>
            <Journal labels={labels} language={language} events={status?.events ?? []}
              disabled={!connected || configured !== true || busy} addNote={addNote} />
          </div>
        </div>
      </div>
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
