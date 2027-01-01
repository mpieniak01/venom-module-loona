"use client";

import { Suspense, useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import {
  Activity, ArrowUpFromLine, Blocks, Download, Gamepad2, Heart, Images, RefreshCw, ScrollText, Settings2, SlidersHorizontal, Smile,
} from "lucide-react";
import { RobotPilot, RobotPilotBattery } from "@/components/robot-pilot/robot-pilot";
import { useLoonaStick } from "./lib/use-loona-stick";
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
import { chargeCycleActive, displayUpload } from "./lib/loona-api";
import { loonaBattery, MIN_DRIVE_BATTERY } from "./lib/loona-battery";
import { loonaLabels, type LoonaLabels } from "./lib/loona-labels";
import { useLoona } from "./lib/use-loona";
import styles from "./loona.module.css";

const tabIcons = [
  ["pilot", Gamepad2], ["programming", Blocks], ["media", Images], ["state", Activity],
  ["settings", Settings2], ["advanced", SlidersHorizontal], ["journal", ScrollText],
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
      batteryOverlay={<RobotPilotBattery {...loonaBattery(status, connected)} overlay />}
      previewRecoveryPending={previewRecoveryPending || Boolean(status?.busy)} resumePreview={resumePreview} sharedMedia={status?.media} cameraDeviceId={status?.camera_device_id} videoOnly />
  </section>;
}

function LoonaPilot() {
  const { language } = useLanguage();
  const labels = loonaLabels[language];
  const {
    configured, status, reservation, capabilities, loading, busy, ownsSession, checkingSession, connected, error, operation,
    readStatus, openPilot, closePilot, move, action, setPose, setBrightness, setPrivacy, setRecharge, startCharging, cancelCharging, show, showFile, stop, addNote,
    displaying, previewRecoveryPending, resumePreview,
  } = useLoona(labels);
  const [tab, setTab] = useState("pilot");
  const programming = tab === "programming";
  const tabs = tabIcons.map(([id, Icon], i) => ({ id, label: labels.tabs[i], icon: <Icon size={16} aria-hidden /> }));
  const [selectedShow, setSelectedShow] = useState<number>();
  const [displayFile, setDisplayFile] = useState<File>();
  const [displayFailed, setDisplayFailed] = useState(false);
  const validDisplayFile = displayFile ? displayUpload(displayFile) !== null : false;
  const phase = status?.phase;
  const canOpen = connected && configured === true && phase === "idle" && !busy &&
    (reservation?.phase === "available" || reservation?.phase === "lost");
  const chargeActive = chargeCycleActive(status?.charge_cycle);
  const canClose = connected && !chargeActive && !busy && !reservation?.program_running && (reservation?.phase === "reserved" || reservation?.phase === "reserving" ||
    (ownsSession && phase !== "idle" && phase !== "reading"));
  const canStop = connected && (chargeActive || Boolean(phase && phase !== "idle" && phase !== "reading"));
  const pilotActive = connected && reservation?.phase === "reserved" && phase === "active" && status?.mode === 1000;
  const folded = status?.posture === 40000;
  const controlsEnabled = pilotActive && !chargeActive && !reservation.program_running;
  const age = status?.readings?.battery_age_seconds;
  const power = loonaBattery(status, connected);
  const battery = power.batteryStatus.stale ? null : power.battery;
  const allowed = tab === "pilot" && controlsEnabled && !busy && !displaying && status.posture === 50000 &&
    battery != null && battery >= MIN_DRIVE_BATTERY && !status.media_stopping && status.media?.phase === "connected";
  const stick = useLoonaStick(allowed, status?.media?.id, reservation?.generation);
  const brake = {
    stopDisabled: !canStop,
    onStop: () => { if (!stick.stopDrive()) void stop(); },
  };
  const controlsBusy = busy || stick.busy || Boolean(status?.busy);
  const ready = stick.ready && (stick.busy || (!controlsBusy && status?.drive_state === "stop_sent"));
  const hint = !pilotActive ? labels.startStick : reservation.program_running ? labels.programRunning :
    status.posture !== 50000 ? labels.uprightStick : battery == null ? labels.staleBattery :
    battery < MIN_DRIVE_BATTERY ? labels.lowBattery : controlsBusy ? labels.displayBusy :
    status.drive_state !== "stop_sent" ? labels.stopHint : labels.cameraStick;
  const canAct = controlsEnabled && !controlsBusy;
  const showNumber = capabilities?.shows.find(number => number === selectedShow) ?? capabilities?.shows[0];
  const canRead = connected && configured === true && (phase === "idle" || pilotActive) && !busy && !stick.busy && !chargeActive;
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

  const head = capabilities?.pose?.head;
  const drive = status?.drive_state === "moving" ? labels.moving :
    status?.drive_state === "stop_sent" ? labels.stopSent : labels.driveUnknown;
  const info = power.batteryStatus.charging ? labels.charging : chargeActive ? labels.chargeCycle :
    reservation?.program_running ? labels.programRunning : connectionText;

  return (
    <RobotPilot title="Loona" connected={pilotActive} {...power}
      status={<Badge className={styles.pill} tone={connectionTone} role="status" title={connectionText}>{info}</Badge>}
      headerActions={<>
        <Button size="sm" variant="secondary" disabled={!canRead} onClick={() => void readStatus()}>
          <RefreshCw size={16} aria-hidden="true" />{labels.refresh}
        </Button>
        {canClose ? (
          <Button size="sm" variant="secondary" disabled={stick.busy} title={labels.closeHint} onClick={() => void closePilot()}>
            {labels.close}
          </Button>
        ) : (
          <Button size="sm" disabled={!canOpen} onClick={() => void openPilot()}>{labels.open}</Button>
        )}
      </>}
      tabs={tabs} activeTab={tab} onTab={setTab} showCamera={programming}
      camera={batteryOverlay => <LoonaMedia batteryOverlay={batteryOverlay} active={pilotActive} displaying={displaying} previewRecoveryPending={previewRecoveryPending || Boolean(status?.busy)}
        resumePreview={resumePreview} sharedMedia={status?.media} cameraDeviceId={status?.camera_device_id} language={language}
        visible={programming || tab === "pilot"} videoOnly={programming} onFrame={stick.onFrame} driving={stick.busy}
        onReserve={canOpen ? openPilot : undefined} reserveLabel={labels.open}
        onSettings={() => { stick.stopDrive(); setTab("settings"); }} />}
      joystickEnabled={ready} joystickHint={hint} moving={stick.busy || status?.drive_state === "moving"} onStick={stick.onStick}
      arrowsHaveStop
      arrows={<>
        <DirectionPad label={labels.directions} labels={labels} {...brake}
          enabled={canAct && !folded && status?.movement_token ? capabilities?.movements ?? [] : []}
          onDirection={direction => void move(direction)} />
        <p className="rp-pad-mode">{labels.stepMode}</p>
      </>}
      {...brake}
      adjustment={<ControlSlider label={labels.headShort} limits={head ?? { min: 0, max: 1 }}
        confirmed={status?.pose?.head ?? head?.home ?? null} disabled={!head || !controlsEnabled || folded} busy={controlsBusy}
        className={styles.head} stepLabels={[labels["lower-head"], labels["raise-head"]]} submit={position => setPose("head", position)} />}
      actions={<>
        <button className={styles.quick} type="button" disabled={!canAct || !folded} onClick={() => void action("stand")}>
          <ArrowUpFromLine size={17} aria-hidden />{labels.stand}
        </button>
        <button className={styles.quick} type="button" disabled={!canAct || folded || !capabilities?.actions.some(a => a.id === "make-a-face")}
          onClick={() => void action("make-a-face")}><Smile size={17} aria-hidden />{labels.quickFace}</button>
        <button className={styles.quick} type="button" disabled={!canAct || folded || !capabilities?.actions.some(a => a.id === "shy")}
          onClick={() => void action("shy")}><Heart size={17} aria-hidden />{labels.quickShy}</button>
      </>}
      message={<>
        {configured === false && <p className={styles.notice}>{labels.setupHint}</p>}
        {error && <p className={styles.error} role="alert">{error}</p>}
        {stick.issue && <p className={styles.error} role="alert">{labels[stick.issue]}</p>}
        {operation?.detail && operation.state !== "failed" && operation.state !== "completed" && (
          <p className={styles.notice} role="status"><strong>{labels.insight}</strong> · {operation.detail}</p>
        )}
      </>}
    >
      <section className={styles.panel} hidden={!programming}>
        <LoonaProgramming movementToken={status?.movement_token} language={language} active={programming} {...brake}
          generation={pilotActive ? reservation.generation : undefined} />
      </section>

      <div className={styles.columns} hidden={tab !== "media"}>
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
          {pilotActive && <p className={styles.muted}>{labels.showIdle}</p>}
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
        {capabilities?.blockly_display && (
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
      </div>
      {tab === "state" && <div className={styles.stack}>
        <Telemetry status={status} language={language} labels={labels} />
        <LoonaSettings {...settingsProps} section="charging" />
      </div>}
      {tab === "settings" && <LoonaSettings {...settingsProps} section="interaction" />}
      {tab === "advanced" && <Panel title={labels.tabs[5]}>
        <dl className={styles.settingsList}>
          <div className={styles.settingsRow}><dt>{labels.drive}</dt><dd>{drive}</dd></div>
          <div className={styles.settingsRow}><dt>{labels.mediaPeer}</dt><dd>{status?.media == null ? "—" : status.media.phase === "connected" ? labels.active : labels.connecting}</dd></div>
          <div className={styles.settingsRow}><dt>{labels.frameAge}</dt>
            <dd>{status?.media?.frame_age_seconds == null ? "—" : status.media.frame_age_seconds.toFixed(2) + " s"}</dd>
          </div>
          <div className={styles.settingsRow}><dt>{labels.batteryAge}</dt><dd>{age == null ? "—" : Math.round(age) + " s"}</dd></div>
          {operation?.detail && <div className={styles.settingsRow}><dt>{labels.insight}</dt><dd>{operation.detail}</dd></div>}
        </dl>
      </Panel>}
      <div hidden={tab !== "journal"}>
        <Journal labels={labels} language={language} events={status?.events ?? []}
          disabled={!connected || configured !== true || busy || stick.busy} addNote={addNote} />
      </div>
    </RobotPilot>
  );
}
