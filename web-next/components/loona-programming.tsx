"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Play, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { loonaRequest, type LoonaDirection } from "../lib/loona-api";
import { loonaLabels } from "../lib/loona-labels";
import { DirectionPad, type BrakeProps } from "./direction-pad";

const blocks = [
  "stop", "status", "frame", "head", "left-ear-up", "right-ear-up",
  "left-ear-back", "right-ear-back", "screen-dim", "screen-normal",
  "wait", "wait-long", "battery-check", "posture-check",
  "head-neutral", "left-ear-forward", "right-ear-forward", "direction",
] as const;
type Block = typeof blocks[number];
type Run = { phase: string; completed_cycles?: number; direction_input?: string | null; steps: { block: Block; state: string; detail: string }[] };
type Language = "pl" | "en" | "de";
const directions: readonly LoonaDirection[] = ["forward", "backward", "left", "right"];
const poseBlocks = new Set<Block>(["head", "head-neutral", "left-ear-up", "right-ear-up", "left-ear-back", "right-ear-back",
  "left-ear-forward", "right-ear-forward"]);
const example: Block[] = ["stop", "battery-check", "posture-check", "left-ear-up", "wait", "left-ear-back",
  "right-ear-up", "wait", "right-ear-back", "status"];

const monitoringExample: Block[] = ["battery-check", "posture-check", "frame", "wait-long"];

const driveExample: Block[] = ["stop", "posture-check", "direction", "status"];

const copy = {
  pl: { title: "Program testowy", add: "Dodaj blok", remove: "Usuń", up: "W górę", down: "W dół", run: "Uruchom program",
    example: "Wczytaj próbę uszu", monitor: "Wczytaj monitoring", drive: "Wczytaj sterowanie krokowe", control: "Sterowanie programem", controlHint: "Strzałki działają, gdy program czeka na kierunek. Naciśnięcie wykonuje jeden ruch.", repeat: "Powtarzaj do naciśnięcia STOP", cycles: "Ukończone cykle", stopFirst: "Dodaj STOP jako pierwszy blok programu z ruchem.", hint: "Zarezerwuj Loonę i uruchom podgląd przed próbą z klatkami. STOP przerywa program.",
    log: "Dziennik programu", error: "Nie udało się odczytać programu.", startError: "Nie udało się uruchomić programu.", state: { idle: "Gotowy", running: "W toku", completed: "Zakończony", cancelled: "Przerwany", failed: "Błąd", pending: "Oczekuje" },
    blocks: { stop: "STOP", status: "Odczytaj stan", frame: "Czekaj na świeżą klatkę", head: "Ustaw głowę na 700", direction: "Poczekaj na kierunek i wykonaj jeden ruch",
      "left-ear-up": "Unieś lewe ucho", "right-ear-up": "Unieś prawe ucho",
      "left-ear-back": "Połóż lewe ucho do tyłu", "right-ear-back": "Połóż prawe ucho do tyłu",
      "screen-dim": "Przyciemnij ekran do 10", "screen-normal": "Ustaw jasność ekranu na 46",
      wait: "Odczekaj 2 s", "wait-long": "Odczekaj 5 s", "head-neutral": "Ustaw głowę w pozycji neutralnej",
      "left-ear-forward": "Ustaw lewe ucho do przodu", "right-ear-forward": "Ustaw prawe ucho do przodu", "battery-check": "Wymagaj baterii ≥ 20%", "posture-check": "Wymagaj normalnej postawy" } },
  en: { title: "Test program", add: "Add block", remove: "Remove", up: "Move up", down: "Move down", run: "Run program",
    example: "Load ear test", monitor: "Load monitoring", drive: "Load step-by-step driving", control: "Program controls", controlHint: "The arrows work when the program is waiting for a direction. A press performs one movement.", repeat: "Repeat until STOP is pressed", cycles: "Completed cycles", stopFirst: "Start a movement program with a STOP block.", hint: "Reserve Loona and open the preview before testing frames. STOP cancels the program.",
    log: "Program log", error: "Could not read the program.", startError: "Could not start the program.", state: { idle: "Ready", running: "Running", completed: "Completed", cancelled: "Cancelled", failed: "Failed", pending: "Pending" },
    blocks: { stop: "STOP", status: "Read status", frame: "Wait for a fresh frame", head: "Set head to 700", direction: "Wait for a direction and move once",
      "left-ear-up": "Raise left ear", "right-ear-up": "Raise right ear",
      "left-ear-back": "Set left ear back", "right-ear-back": "Set right ear back",
      "screen-dim": "Dim screen to 10", "screen-normal": "Set screen brightness to 46",
      wait: "Wait 2 s", "wait-long": "Wait 5 s", "head-neutral": "Return head to neutral",
      "left-ear-forward": "Set left ear forward", "right-ear-forward": "Set right ear forward", "battery-check": "Require battery ≥ 20%", "posture-check": "Require normal posture" } },
  de: { title: "Testprogramm", add: "Block hinzufügen", remove: "Entfernen", up: "Nach oben", down: "Nach unten", run: "Programm starten",
    example: "Ohrtest laden", monitor: "Überwachung laden", drive: "Schrittsteuerung laden", control: "Programmsteuerung", controlHint: "Die Pfeile sind aktiv, wenn das Programm auf eine Richtung wartet. Ein Tastendruck führt eine Bewegung aus.", repeat: "Bis zum Drücken von STOPP wiederholen", cycles: "Abgeschlossene Zyklen", stopFirst: "Beginne ein Bewegungsprogramm mit einem STOPP-Block.", hint: "Reserviere Loona und öffne die Vorschau vor dem Bildtest. STOPP bricht das Programm ab.",
    log: "Programmprotokoll", error: "Programm konnte nicht gelesen werden.", startError: "Das Programm konnte nicht gestartet werden.", state: { idle: "Bereit", running: "Läuft", completed: "Abgeschlossen", cancelled: "Abgebrochen", failed: "Fehler", pending: "Wartet" },
    blocks: { stop: "STOPP", status: "Status lesen", frame: "Auf ein neues Bild warten", head: "Kopf auf 700 stellen", direction: "Auf eine Richtung warten und einmal fahren",
      "left-ear-up": "Linkes Ohr heben", "right-ear-up": "Rechtes Ohr heben",
      "left-ear-back": "Linkes Ohr nach hinten legen", "right-ear-back": "Rechtes Ohr nach hinten legen",
      "screen-dim": "Bildschirm auf 10 dimmen", "screen-normal": "Bildschirmhelligkeit auf 46 stellen",
      wait: "2 s warten", "wait-long": "5 s warten", "head-neutral": "Kopf neutral stellen",
      "left-ear-forward": "Linkes Ohr nach vorn stellen", "right-ear-forward": "Rechtes Ohr nach vorn stellen", "battery-check": "Akku ≥ 20 % voraussetzen", "posture-check": "Normale Haltung voraussetzen" } },
} as const;

export function LoonaProgramming({ language, generation, active = true, movementToken, ...brake }: BrakeProps & {
  movementToken?: string | null;
  language: Language; generation?: number; active?: boolean;
}) {
  const t = copy[language];
  const controlsHeadingId = useId();
  const [plan, setPlan] = useState<Block[]>(["stop", "status", "frame", "head", "frame"]);
  const [repeat, setRepeat] = useState(false);
  const [selected, setSelected] = useState<Block>("status");
  const [run, setRun] = useState<Run>();
  const [sending, setSending] = useState(false);
  const [readError, setReadError] = useState(false);
  const [startError, setStartError] = useState<string>();
  const startVersion = useRef(0);
  const starting = useRef(false);
  const running = sending || run?.phase === "running";
  const canSendDirection = active && generation !== undefined && !sending && !readError &&
    run?.phase === "running" && Boolean(run.direction_input) && Boolean(movementToken);
  const needsInitialStop = plan[0] !== "stop" && plan.some(block => poseBlocks.has(block) || block === "direction");

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const version = startVersion.current;
      const isCurrent = () => !controller.signal.aborted && version === startVersion.current;
      try {
        if (starting.current) return;
        const updated = await loonaRequest<Run>("/program", { signal: controller.signal });
        if (isCurrent()) {
          setRun(updated);
          setReadError(false);
        }
      } catch {
        if (isCurrent()) setReadError(true);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), 500);
      }
    }
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active]);

  async function start() {
    if (generation === undefined || starting.current) return;
    starting.current = true;
    startVersion.current += 1;
    setSending(true);
    setStartError(undefined);
    try {
      setRun(await loonaRequest<Run>("/program", {
        method: "POST", body: { blocks: plan, generation, ...(repeat && { repeat: true }) },
      }));
    } catch (problem) {
      setStartError(problem instanceof Error ? problem.message : t.startError);
    } finally {
      starting.current = false;
      setSending(false);
    }
  }

  async function sendDirection(direction: LoonaDirection) {
    const inputId = run?.direction_input;
    if (!inputId || !canSendDirection || starting.current) return;
    starting.current = true;
    startVersion.current += 1;
    setSending(true);
    setStartError(undefined);
    try {
      setRun(await loonaRequest<Run>("/program/direction", {
        method: "POST", body: { input_id: inputId, direction, movement_token: movementToken },
      }));
    } catch (problem) {
      setStartError(problem instanceof Error ? problem.message : t.startError);
    } finally {
      starting.current = false;
      setSending(false);
    }
  }

  function reorder(index: number, offset: number) {
    const updated = [...plan];
    const [block] = updated.splice(index, 1);
    updated.splice(index + offset, 0, block);
    setPlan(updated);
  }

  function stateLabel(value: string) {
    return t.state[value as keyof typeof t.state] ?? value;
  }

  return <section data-loona-program>
    <h2 className="font-semibold">{t.title}</h2>
    <div data-presets>
      <Button size="sm" variant="outline" disabled={running} onClick={() => { setPlan(example); setRepeat(false); }}>
        {t.example}
      </Button>
      <Button size="sm" variant="outline" disabled={running} onClick={() => {
        setPlan(monitoringExample);
        setRepeat(true);
      }}>{t.monitor}</Button>
      <Button size="sm" variant="outline" disabled={running} onClick={() => {
        setPlan(driveExample);
        setRepeat(true);
      }}>{t.drive}</Button>
    </div>
    <p className="text-sm text-theme-secondary">{t.hint}</p>
    <section data-control aria-labelledby={controlsHeadingId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={controlsHeadingId} className="font-medium">{t.control}</h3>
        <Button size="sm" disabled={generation === undefined || !run || running || !plan.length || needsInitialStop}
          onClick={() => void start()}><Play size={15} aria-hidden />{t.run}</Button>
      </div>
      <p className="text-sm text-theme-secondary">{t.controlHint}</p>
      <DirectionPad label={t.control} labels={loonaLabels[language]} {...brake}
        enabled={canSendDirection ? directions : []} onDirection={direction => void sendDirection(direction)} />
    </section>
    {needsInitialStop && <p className="text-sm text-theme-secondary">{t.stopFirst}</p>}
    <ol data-plan>
      {plan.map((block, index) => <li key={index}>
        <span>{index + 1}. {t.blocks[block]}</span>
        <div className="flex gap-1">
          <Button size="sm" variant="ghost" disabled={running || index === 0} onClick={() => reorder(index, -1)}
            title={t.up} aria-label={t.up}><ArrowUp size={17} aria-hidden /></Button>
          <Button size="sm" variant="ghost" disabled={running || index === plan.length - 1} onClick={() => reorder(index, 1)}
            title={t.down} aria-label={t.down}><ArrowDown size={17} aria-hidden /></Button>
          <Button size="sm" variant="ghost" disabled={running} onClick={() => setPlan(plan.filter((_, i) => i !== index))}
            title={t.remove} aria-label={t.remove}><Trash2 size={17} aria-hidden /></Button>
        </div>
      </li>)}
    </ol>
    <div data-add>
      <select aria-label={t.add} disabled={running || plan.length >= 12} value={selected}
        onChange={event => setSelected(event.target.value as Block)}>
        {blocks.map(block => <option key={block} value={block}>{t.blocks[block]}</option>)}
      </select>
      <Button size="sm" variant="outline" disabled={running || plan.length >= 12} onClick={() => setPlan([...plan, selected])}><Plus size={16} aria-hidden />{t.add}</Button>
    </div>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={repeat} disabled={running}
      onChange={event => setRepeat(event.target.checked)} />{t.repeat}</label>
    {readError && <p role="alert" className="text-sm text-theme-secondary">{t.error}</p>}
    {startError && <p role="alert" className="text-sm text-theme-secondary">{startError}</p>}
    <section data-log aria-label={t.log} className="space-y-2">
      <h3 className="font-medium">{t.log}</h3>
      <p role="status">{stateLabel(run?.phase ?? "idle")}</p>
      {run?.completed_cycles !== undefined && <p className="text-sm">{t.cycles} {run.completed_cycles}</p>}
      <ol className="space-y-1 text-sm text-theme-secondary">
        {run?.steps.map((step, index) => <li key={index}>
          {index + 1}. {t.blocks[step.block]} · {stateLabel(step.state)}{step.detail && " · " + step.detail}
        </li>)}
      </ol>
    </section>
  </section>;
}
