import type { IconAppearance } from '@internal/icons';

import { PhaseIcon, phaseAppearance } from './board-icons';
import type { PhaseLook } from './board-icons';
import { StoredIconPicker } from './stored-icon-picker';
import { RenamePopover, RenamePopoverTrigger } from '@/ds/components/RenamePopover';
import type { RenamePopoverProps } from '@/ds/components/RenamePopover';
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
