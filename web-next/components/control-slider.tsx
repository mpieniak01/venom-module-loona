import React from "react";
import { Minus, Plus } from "lucide-react";
import type { LoonaRange } from "../lib/loona-api";

export function ControlSlider({ label, limits, confirmed, disabled, busy, submit, className, stepLabels }: {
  label: string;
  limits: LoonaRange;
  confirmed: number | null;
  disabled: boolean;
  busy: boolean;
  submit: (value: number) => Promise<boolean>;
  className: string;
  stepLabels?: [string, string];
}) {
  const id = React.useId();
  const [lastConfirmed, setLastConfirmed] = React.useState(confirmed);
  const [accepted, setAccepted] = React.useState(confirmed);
  const [draft, setDraft] = React.useState<number | null>(null);
  const submitting = React.useRef(false);

  if (confirmed !== lastConfirmed) {
    setLastConfirmed(confirmed);
    setAccepted(confirmed);
  }

  const value = draft ?? accepted;

  async function apply(next = draft) {
    if (disabled || busy || submitting.current || next === null) return;
    if (next === accepted) {
      setDraft(null);
      return;
    }

    submitting.current = true;
    try {
      if (await submit(next)) setAccepted(next);
    } finally {
      submitting.current = false;
      setDraft(null);
    }
  }

  function cancelEdit() {
    if (!submitting.current) setDraft(null);
  }

  function stepButton(plus: boolean) {
    if (!stepLabels) return null;
    const Icon = plus ? Plus : Minus;
    const change = Math.max(1, Math.round((limits.max - limits.min) / 20));
    const next = Math.min(limits.max, Math.max(limits.min, (value ?? limits.min) + (plus ? change : -change)));
    return <button type="button" aria-label={stepLabels[plus ? 1 : 0]} disabled={disabled || busy || value === null || next === value}
      onClick={() => void apply(next)}><Icon size={16} aria-hidden /></button>;
  }

  return (
    <div className={className}>
      <label htmlFor={id}>{label}</label>
      <output>{value ?? "—"}</output>
      {stepButton(false)}
      <input id={id} type="range" min={limits.min} max={limits.max} value={value ?? limits.min}
        disabled={disabled || confirmed === null}
        aria-disabled={busy || undefined}
        onChange={event => {
          if (!busy && !submitting.current) setDraft(event.currentTarget.valueAsNumber);
        }}
        onPointerUp={() => void apply()}
        onPointerCancel={cancelEdit}
        onBlur={cancelEdit}
        onKeyUp={event => {
          if (/^(Arrow|Home|End|Page)/.test(event.key)) void apply();
        }} />
      {stepButton(true)}
    </div>
  );
}
