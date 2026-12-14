import { ICON_HUES, parseIconAppearance } from '@internal/icons';
import type { IconAppearance, StoredIcon } from '@internal/icons';
import { BOARD_LIST_GROUP_HEADER_SURFACE_CLASS } from './board-layout';
import { ICON_CATALOG } from '@/ds/components/IconPicker/icon-catalog';
import { iconPaint } from '@/ds/components/IconPicker/icon-paint';
import type { IconPaint } from '@/ds/components/IconPicker/icon-paint';
import { IconKanbanView } from '@/ds/icons/central/IconKanbanView';
import { cn } from '@/utils/cn';

/** How a phase behaves: waiting on someone, being worked, or finished. Mirrors `@mastra/factory/boards`. */
export type BoardPhaseKind = 'resting' | 'working' | 'terminal';

/** A board phase id. What a phase looks like comes from its stored icon and kind, never from its id. */
export type BoardStageId = string;

export interface BoardStage {
  id: BoardStageId;
  label: string;
}

/** What a phase is drawn from: the icon stored on it, if any, and its kind. */
export interface PhaseLook {
  kind?: BoardPhaseKind;
  icon?: StoredIcon | null;
}

const KIND_APPEARANCES = {
  resting: { name: 'circle-dashed' },
  working: { name: 'progress-half', hue: ICON_HUES.blue },
  terminal: { name: 'circle-check', hue: ICON_HUES.green },
} as const satisfies Record<BoardPhaseKind, IconAppearance>;

/**
 * The icon and hue a phase is drawn with: its stored icon, or its kind's default when it has none or
 * names an icon this build does not know. A phase of unknown kind is drawn as resting.
 */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function phaseAppearance({ kind, icon }: PhaseLook): IconAppearance {
  return parseIconAppearance(icon) ?? KIND_APPEARANCES[kind ?? 'resting'] ?? KIND_APPEARANCES.resting;
}

/** How a phase's color draws: its lane fills, its marks, and the hue they read. */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function phasePaint(look: PhaseLook): IconPaint {
  return iconPaint(phaseAppearance(look).hue);
}

/** Lane headers fade the phase's tint into a band: raised card in dark, a fill in light where card is white. */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function laneHeaderTintClass(paint: IconPaint): string {
  return cn(BOARD_LIST_GROUP_HEADER_SURFACE_CLASS, 'bg-linear-to-r to-transparent', paint.fadeFrom);
}

export const unfocusedStageClass = 'opacity-30';

export function PhaseIcon({
  kind,
  icon,
  decorative = false,
}: PhaseLook & {
  /** Beside text that already names the phase, the icon adds nothing to the accessible name. */
  decorative?: boolean;
}) {
  const appearance = phaseAppearance({ kind, icon });
  const { Glyph } = ICON_CATALOG[appearance.name];
  const paint = iconPaint(appearance.hue);
  const glyph = <Glyph tone={paint.tone} style={paint.style} className="size-icon-md shrink-0" />;
  if (decorative || !kind) return glyph;
  return (
    <span role="img" aria-label={`${kind} phase`} className="inline-flex shrink-0">
      {glyph}
    </span>
  );
}

/** A board's icon in its hue, or the board glyph while it has none or names one this build does not know. */
export function BoardIcon({ icon, className }: { icon?: StoredIcon | null; className?: string }) {
  const appearance = parseIconAppearance(icon);
  if (!appearance) return <IconKanbanView aria-hidden className={className} />;
  const { Glyph } = ICON_CATALOG[appearance.name];
  const paint = iconPaint(appearance.hue);
  return <Glyph aria-hidden tone={paint.tone} style={paint.style} className={className} />;
}
