import React from "react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CircleStop } from "lucide-react";
import type { LoonaDirection } from "../lib/loona-api";

const directions = [
  ["forward", ArrowUp, 1, 2],
  ["left", ArrowLeft, 2, 1],
  ["right", ArrowRight, 2, 3],
  ["backward", ArrowDown, 3, 2],
] as const;

export type BrakeProps = {
  onStop: () => void;
  stopDisabled: boolean;
};

export function DirectionPad({ label, labels, enabled, onDirection, onStop, stopDisabled }: BrakeProps & {
  label: string;
  labels: Record<LoonaDirection | "stopHint", string>;
  enabled: readonly LoonaDirection[];
  onDirection: (direction: LoonaDirection) => void;
}) {
  return (
    <div className="rp-pad" role="group" aria-label={label}>
      {directions.map(([direction, Icon, gridRow, gridColumn]) => (
        <button key={direction} type="button" className="rp-key" style={{ gridRow, gridColumn }}
          aria-label={labels[direction]} title={labels[direction]}
          disabled={!enabled.includes(direction)} onClick={() => onDirection(direction)}>
          <Icon size={24} aria-hidden="true" />
        </button>
      ))}
      <button type="button" className="rp-brake" style={{ gridRow: 2, gridColumn: 2 }}
        title={labels.stopHint} disabled={stopDisabled} onClick={onStop}>
        <CircleStop size={20} aria-hidden="true" /><span>STOP</span>
      </button>
    </div>
  );
}
