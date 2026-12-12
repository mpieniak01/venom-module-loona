import React from "react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from "lucide-react";
import type { LoonaDirection } from "../lib/loona-api";

const directions = [
  ["forward", ArrowUp],
  ["left", ArrowLeft],
  ["right", ArrowRight],
  ["backward", ArrowDown],
] as const;

export type DirectionPadStyles = Record<LoonaDirection | "pad" | "arrow", string>;

export function DirectionPad({ label, labels, styles, enabled, onDirection }: {
  label: string;
  labels: Record<LoonaDirection, string>;
  styles: DirectionPadStyles;
  enabled: readonly LoonaDirection[];
  onDirection: (direction: LoonaDirection) => void;
}) {
  return (
    <div className={styles.pad} role="group" aria-label={label}>
      {directions.map(([direction, Icon]) => (
        <button key={direction} type="button" className={styles.arrow + " " + styles[direction]}
          disabled={!enabled.includes(direction)} onClick={() => onDirection(direction)}>
          <Icon size={24} aria-hidden="true" />
          <span>{labels[direction]}</span>
        </button>
      ))}
    </div>
  );
}
