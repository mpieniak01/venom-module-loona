import React from "react";
import type { LoonaRange } from "../lib/loona-api";

export function ControlSlider({ label, limits, confirmed, disabled, busy, submit, className }: {
  label: string;
  limits: LoonaRange;
  confirmed: number | null;
  disabled: boolean;
  busy: boolean;
  submit: (value: number) => Promise<boolean>;
  className: string;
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

  async function apply() {
    if (disabled || busy || submitting.current || draft === null) return;
    if (draft === accepted) {
      setDraft(null);
      return;
    }

    submitting.current = true;
    try {
      if (await submit(draft)) setAccepted(draft);
    } finally {
      submitting.current = false;
      setDraft(null);
    }
  }

  function cancelEdit() {
    if (!submitting.current) setDraft(null);
  }

  return (
    <div className={className}>
      <label htmlFor={id}>{label}</label>
      <output>{value ?? "—"}</output>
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
    </div>
  );
}
