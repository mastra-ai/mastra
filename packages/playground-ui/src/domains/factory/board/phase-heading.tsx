import type { IconAppearance } from '@internal/icons';
import type { ReactNode } from 'react';

import { PhaseIcon, phaseAppearance, phasePaint } from './board-icons';
import type { PhaseLook } from './board-icons';
import { PHASE_HEADING_PILL_LAYOUT_CLASS } from './board-layout';
import { StoredIconPicker } from './stored-icon-picker';
import { RenamePopover, RenamePopoverTrigger } from '@/ds/components/RenamePopover';
import type { RenamePopoverProps } from '@/ds/components/RenamePopover';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/utils/cn';

/** The longest name Factory stores for a board or a phase. */
export const MAX_BOARD_NAME_LENGTH = 128;

/** What someone who may edit the board changes right on a phase's header. */
export interface PhaseHeadingEdits {
  /** Saves the new name; a rejection shows its message beside the name being typed. */
  onRename: (name: string) => Promise<unknown>;
  /** `null` goes back to the default for the phase's kind. */
  onIconChange: (icon: IconAppearance | null) => void;
}

/** The pill a phase's icon, name and `PhaseTaskCount` sit in on its header, filled with the phase's tint. */
export function PhaseHeadingPill({ phase, children }: { phase?: PhaseLook; children: ReactNode }) {
  const paint = phasePaint(phase ?? {});
  return (
    <span className={cn(PHASE_HEADING_PILL_LAYOUT_CLASS, paint.tile)} style={paint.style}>
      {children}
    </span>
  );
}

/** How many cards a phase holds, after a ring filled to their share of the board's. An empty board draws no ring. */
export function PhaseTaskCount({ count, total, label }: { count: number; total: number; label: string }) {
  const number = (
    <Txt as="span" variant="meta" tone="muted" numeric>
      {count}
    </Txt>
  );
  if (total === 0) return number;

  const circumference = 2 * Math.PI * 5;
  const ratio = Math.min(count / total, 1);

  return (
    <span
      role="img"
      aria-label={`${count} of ${total} visible board tasks in ${label}`}
      title={`${count} of ${total} visible board tasks`}
      className="flex shrink-0 items-center gap-1"
    >
      {/* Starts at 12 o'clock: the ring is drawn from the right, so it turns a quarter back. */}
      <svg viewBox="0 0 14 14" className="size-icon-sm -rotate-90" aria-hidden>
        <circle cx="7" cy="7" r="5" fill="none" strokeWidth="2" className="stroke-border" />
        <circle
          cx="7"
          cy="7"
          r="5"
          fill="none"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - ratio)}
          className={cn(
            'stroke-foreground transition-[stroke-dashoffset] motion-reduce:transition-none',
            // A round cap draws a dot even at zero length.
            ratio === 0 && 'opacity-0',
          )}
        />
      </svg>
      {number}
    </span>
  );
}

/** A phase's icon in its header. It opens the icon picker for someone who may edit the board. */
export function PhaseHeadingIcon({
  label,
  phase,
  edits,
  className,
}: {
  label: string;
  phase?: PhaseLook;
  edits: PhaseHeadingEdits;
  className?: string;
}) {
  return (
    <StoredIconPicker
      label={`${label} icon`}
      icon={phase?.icon}
      fallback={<PhaseIcon kind={phase?.kind} decorative />}
      defaultHue={phaseAppearance({ kind: phase?.kind }).hue}
      size="md"
      variant="plain"
      // The hover fill overhangs the icon, so the header looks the same as for someone who can't edit it.
      className={cn('-m-1', className)}
      onChange={edits.onIconChange}
    />
  );
}

/** A phase's name in its header, which opens a popover to rename it. Takes the typography of the heading around it. */
export function PhaseHeadingName({
  label,
  edits,
  side,
  className,
}: {
  label: string;
  edits: PhaseHeadingEdits;
  /** Where the popover opens from the name: below it, unless the name runs top to bottom. */
  side?: RenamePopoverProps['side'];
  className?: string;
}) {
  return (
    <RenamePopover
      name={label}
      label="Phase name"
      maxLength={MAX_BOARD_NAME_LENGTH}
      onRename={edits.onRename}
      side={side}
    >
      <RenamePopoverTrigger className={className}>{label}</RenamePopoverTrigger>
    </RenamePopover>
  );
}
