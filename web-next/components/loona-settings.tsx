"use client";

import React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { chargeCycleActive, type LoonaChargeCycle, type LoonaDeviceSettings, type LoonaPrivacyKey, type LoonaRange } from "../lib/loona-api";

const groups = [
  ["camera", "microphone", "voice_interaction", "ai_draw"],
  ["ai_chat", "image_text", "image_text_chat", "auto_gpt", "listen_actively", "face_recognition", "voice"],
  [
    "is_auto_recharge", "is_no_inter_auto_recharge", "is_auto_drive_out", "is_hello_auto_drive_out",
    "recharge_battery", "recharge_minutes", "recharge_priority", "auto_exit_charge_max_battery",
    "hello_exit_charge_max_battery", "not_disturb_start_time", "not_disturb_end_time", "recharge_failed_twice_paths",
  ],
] as const;

const cycleLabels = {
  en: {
    releasing: "Releasing pilot for docking.", waiting_for_dock: "Waiting for Loona to dock.",
    charging: "Loona confirmed charging mode.", recovering: "Recovering pilot.",
    completed: "Pilot recovered. STOP sent.", cancelled: "Cycle cancelled. Pilot recovered. STOP sent.",
    failed: "Charging cycle failed.",
  },
  de: {
    releasing: "Pilot wird zum Andocken freigegeben.", waiting_for_dock: "Warten auf das Andocken.",
    charging: "Loona hat den Lademodus bestätigt.", recovering: "Pilot wird wiederhergestellt.",
    completed: "Pilot wiederhergestellt. STOP gesendet.", cancelled: "Zyklus abgebrochen. Pilot wiederhergestellt. STOP gesendet.",
    failed: "Ladezyklus fehlgeschlagen.",
  },
};

const copy = {
  pl: {
    save: "Zapisz", start: "Rozpocznij cykl ładowania", cancel: "Przerwij i odzyskaj sesję", chargeConfirm: "Loona zostanie zwolniona do autonomicznego dokowania. Potwierdź wolny przejazd, gotową stację i nadzór nad robotem.", battery: "Ostatnio potwierdzona bateria", chargeHint: "Po rozpoczęciu powiedz „Hello Loona, go to charging” lub poczekaj na automatyczne dokowanie.",
    title: "Ustawienia Loony", interactionTitle: "Prywatność i funkcje AI", priorityOptions: ["Zabawa", "Ładowanie"], refresh: "Odczytaj", on: "Wł.", off: "Wył.",
    unknown: "Brak danych z urządzenia", unavailable: "Odczyt ustawień wymaga zaktualizowanego API.",
    groups: ["Prywatność", "Funkcje AI i interakcja", "Autonomia i ładowanie"],
    labels: {
      camera: "Kamera", microphone: "Mikrofon", voice_interaction: "Interakcja głosowa producenta",
      ai_draw: "Rysowanie AI", ai_chat: "Czat AI", image_text: "Rozpoznawanie obrazu",
      image_text_chat: "Rozmowa o obrazie", auto_gpt: "Automatyczne GPT",
      listen_actively: "Aktywne słuchanie", face_recognition: "Rozpoznawanie twarzy", voice: "Głos",
      is_auto_recharge: "Automatyczne ładowanie", is_no_inter_auto_recharge: "Ładowanie przy braku interakcji",
      is_auto_drive_out: "Automatyczne opuszczanie stacji", is_hello_auto_drive_out: "Wyjazd po przywitaniu",
      recharge_battery: "Próg baterii do ładowania", recharge_minutes: "Czas do ładowania (min)",
      recharge_priority: "Priorytet ładowania", auto_exit_charge_max_battery: "Próg baterii do automatycznego wyjazdu",
      hello_exit_charge_max_battery: "Próg wyjazdu po przywitaniu", not_disturb_start_time: "Nie przeszkadzać od",
      not_disturb_end_time: "Nie przeszkadzać do", recharge_failed_twice_paths: "Trasy z dwoma nieudanymi próbami ładowania",
    },
    hint: "Zmiany prywatności i ładowania wymagają zatrzymanej, zarezerwowanej Loony. Godziny dotyczą okresu ciszy.",
    confirm: "Wyłączyć funkcję? Może to ograniczyć podgląd, komunikację lub rozpoznawanie otoczenia przez Loonę.",
  },
  en: {
    save: "Save", start: "Start charging cycle", cancel: "Cancel and recover pilot", chargeConfirm: "Loona will be released for autonomous docking. Confirm clear access, a ready dock and supervision.", battery: "Last confirmed battery", chargeHint: "After starting, say “Hello Loona, go to charging” or wait for automatic docking.",
    title: "Loona settings", interactionTitle: "Privacy and AI features", priorityOptions: ["Play", "Charging"], refresh: "Read", on: "On", off: "Off",
    unknown: "No values returned by the device", unavailable: "Reading settings requires an updated API.",
    groups: ["Privacy", "AI and interaction", "Autonomy and charging"],
    labels: {
      camera: "Camera", microphone: "Microphone", voice_interaction: "Manufacturer voice interaction",
      ai_draw: "AI drawing", ai_chat: "AI chat", image_text: "Image recognition",
      image_text_chat: "Image conversation", auto_gpt: "Automatic GPT",
      listen_actively: "Active listening", face_recognition: "Face recognition", voice: "Voice",
      is_auto_recharge: "Automatic charging", is_no_inter_auto_recharge: "Charging when idle",
      is_auto_drive_out: "Automatic departure from dock", is_hello_auto_drive_out: "Departure after greeting",
      recharge_battery: "Charging battery threshold", recharge_minutes: "Time before charging (min)",
      recharge_priority: "Charging priority", auto_exit_charge_max_battery: "Automatic departure battery threshold",
      hello_exit_charge_max_battery: "Greeting departure threshold", not_disturb_start_time: "Do not disturb from",
      not_disturb_end_time: "Do not disturb until", recharge_failed_twice_paths: "Routes with two failed charging attempts",
    },
    hint: "Privacy and charging changes require a stopped, reserved Loona. Times define the quiet period.",
    confirm: "Turn this feature off? It may limit preview, communication or Loona’s ability to recognize its surroundings.",
  },
  de: {
    save: "Speichern", start: "Ladezyklus starten", cancel: "Abbrechen und Pilot zurückholen", chargeConfirm: "Loona wird zum autonomen Andocken freigegeben. Bestätige freien Fahrweg, Ladestation und Aufsicht.", battery: "Zuletzt bestätigter Akku", chargeHint: "Sage nach dem Start „Hello Loona, go to charging“ oder warte auf das automatische Andocken.",
    title: "Loona-Einstellungen", interactionTitle: "Datenschutz und KI", priorityOptions: ["Spiel", "Laden"], refresh: "Abfragen", on: "An", off: "Aus",
    unknown: "Keine Gerätedaten", unavailable: "Zum Abfragen der Einstellungen ist eine aktualisierte API erforderlich.",
    groups: ["Datenschutz", "KI und Interaktion", "Autonomie und Laden"],
    labels: {
      camera: "Kamera", microphone: "Mikrofon", voice_interaction: "Sprachinteraktion des Herstellers",
      ai_draw: "KI-Zeichnen", ai_chat: "KI-Chat", image_text: "Bilderkennung",
      image_text_chat: "Bildgespräch", auto_gpt: "Automatisches GPT",
      listen_actively: "Aktives Zuhören", face_recognition: "Gesichtserkennung", voice: "Stimme",
      is_auto_recharge: "Automatisches Laden", is_no_inter_auto_recharge: "Laden bei Inaktivität",
      is_auto_drive_out: "Automatisches Verlassen der Ladestation", is_hello_auto_drive_out: "Abfahrt nach Begrüßung",
      recharge_battery: "Akkuschwelle zum Laden", recharge_minutes: "Zeit bis zum Laden (Min.)",
      recharge_priority: "Ladepriorität", auto_exit_charge_max_battery: "Akkuschwelle für automatische Abfahrt",
      hello_exit_charge_max_battery: "Schwelle für Abfahrt nach Begrüßung", not_disturb_start_time: "Nicht stören ab",
      not_disturb_end_time: "Nicht stören bis", recharge_failed_twice_paths: "Routen mit zwei fehlgeschlagenen Ladeversuchen",
    },
    hint: "Datenschutz und Laden erfordern eine angehaltene, reservierte Loona. Die Zeiten bestimmen die Ruhezeit.",
    confirm: "Funktion ausschalten? Dies kann Vorschau, Kommunikation oder Loonas Umgebungserkennung einschränken.",
  },
};

function RechargeNumber({ value, range, clock, enabled, label, save, options, fieldClass, rangeClass, onSet }: {
  value: number; range: LoonaRange; clock: boolean; enabled: boolean; label: string;
  save: string; options?: string[]; fieldClass?: string; rangeClass?: string; onSet: (value: number) => Promise<boolean>;
}) {
  const format = (number: number) => clock
    ? `${String(Math.floor(number / 3600) % 24).padStart(2, "0")}:${String(Math.floor(number / 60) % 60).padStart(2, "0")}`
    : String(number);
  const [draft, setDraft] = React.useState(format(value));
  const rangeId = React.useId();
  const parts = draft.split(":").map(Number);
  const next = clock ? parts[0] * 3600 + parts[1] * 60 : Number(draft);
  const valid = draft !== "" && Number.isInteger(next) && next >= range.min && next <= range.max;
  return <>
    {options ? (
      <select aria-label={label} className={fieldClass} value={draft} disabled={!enabled}
        onChange={event => setDraft(event.currentTarget.value)}>
        {options.map((option, index) => <option key={option} value={index}>{option}</option>)}
      </select>
    ) : (
      <span className={rangeClass}>
        <Input aria-label={label} type={clock ? "time" : "number"} min={clock ? undefined : range.min}
          aria-invalid={!valid} aria-describedby={valid || clock ? undefined : rangeId}
          max={clock ? undefined : range.max} value={draft} disabled={!enabled}
          onChange={event => setDraft(event.currentTarget.value)} />
        {!valid && !clock && <small id={rangeId} role="alert">{range.min} – {range.max}</small>}
      </span>
    )}
    <Button size="sm" variant="secondary" disabled={!enabled || !valid || next === value}
      onClick={() => void onSet(next)}>{save}</Button>
  </>;
}

export function LoonaSettings({ language, settings, switches, recharge, limits, cycle, cycleSupported, canStart,
  connected, busy, enabled, canRead, onRead, onSet, onRecharge, onStart, onCancel, styles, section = "all" }: {
  language: keyof typeof copy;
  section?: "all" | "interaction" | "charging";
  styles: Record<string, string>;
  settings?: LoonaDeviceSettings | null;
  switches?: LoonaPrivacyKey[];
  recharge?: string[];
  limits?: Record<string, LoonaRange>;
  cycle?: LoonaChargeCycle | null;
  cycleSupported?: boolean;
  canStart: boolean;
  connected: boolean;
  busy: boolean;
  onRecharge: (key: string, value: boolean | number) => Promise<boolean>;
  onStart: () => Promise<boolean>;
  onCancel: () => Promise<boolean>;
  enabled: boolean;
  canRead: boolean;
  onRead: () => Promise<void>;
  onSet: (key: LoonaPrivacyKey, enabled: boolean) => Promise<boolean>;
}) {
  const text = copy[language];
  const title = section === "interaction" ? text.interactionTitle : section === "charging" ? text.groups[2] : text.title;
  return (
    <section className={styles.panel}>
      <div className={styles.panelHeader}>
        <h2 className={styles.panelTitle}>{title}</h2>
        <Button size="sm" variant="secondary" disabled={!canRead || !switches} onClick={() => void onRead()}>
          {text.refresh}
        </Button>
      </div>
      {!switches ? <p className={styles.muted}>{text.unavailable}</p> : (
        <>
          {!settings && <p className={styles.muted}>{text.unknown}</p>}
          {section !== "interaction" && cycleSupported && <div className={styles.chargeCycle}>
            <p className={styles.muted}>{text.chargeHint}</p>
            {cycle && <p className={styles.notice} role="status">{language === "pl" ? cycle.detail : cycleLabels[language][cycle.phase]} {cycle.battery != null && `${text.battery}: ${cycle.battery}% / ${cycle.target_battery}%`}</p>}
            {chargeCycleActive(cycle) ? (
              <Button variant="secondary" disabled={!connected || busy} onClick={() => void onCancel()}>{text.cancel}</Button>
            ) : (
              <Button variant="secondary" disabled={!canStart || settings?.is_auto_drive_out !== true}
                onClick={() => { if (window.confirm(text.chargeConfirm)) void onStart(); }}>{text.start}</Button>
            )}
          </div>}
          {groups.map((keys, index) => {
            if (section !== "all" && (section === "charging") !== (index === 2)) return null;
            return (
              <div className={styles.settingsGroup} key={text.groups[index]}>
                {section !== "charging" && <h3>{text.groups[index]}</h3>}
                <dl className={styles.settingsList}>
                  {keys.map(key => {
                    const value = settings?.[key];
                    const editable = switches.find(item => item === key);
                    const chargeEditable = recharge?.includes(key);
                    const range = limits?.[key];
                    return (
                      <div className={styles.settingsRow} key={key}>
                        <dt>{text.labels[key]}</dt>
                        <dd>
                          {(editable || chargeEditable) && typeof value === "boolean" ? (
                            <span className={styles.settingSwitch}>
                              <span className={styles.muted} aria-hidden="true">{value ? text.on : text.off}</span>
                              <Switch aria-label={text.labels[key]} checked={value} disabled={!enabled}
                                onCheckedChange={next => {
                                  if (editable) {
                                    if (value && !window.confirm(text.confirm)) return;
                                    void onSet(editable, next);
                                  } else void onRecharge(key, next);
                                }} />
                            </span>
                          ) : chargeEditable && range && value != null && typeof value !== "boolean" && Number.isFinite(Number(value)) ? (
                            <RechargeNumber key={`${key}:${value}`} value={Number(value)} range={range} clock={key.startsWith("not_disturb_")}
                              enabled={enabled} label={text.labels[key]} save={text.save} fieldClass={styles.fieldControl} rangeClass={styles.rechargeField}
                              options={key === "recharge_priority" ? text.priorityOptions : undefined} onSet={next => onRecharge(key, next)} />
                          ) : typeof value === "boolean" ? (value ? text.on : text.off) : value ?? "—"}
                        </dd>
                      </div>
                  );
                })}
              </dl>
            </div>
            );
          })}
          <p className={styles.muted}>{text.hint}</p>
        </>
      )}
    </section>
  );
}
