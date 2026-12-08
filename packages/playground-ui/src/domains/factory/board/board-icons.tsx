import { parseIconAppearance } from '@internal/icons';
import type { IconAppearance, IconColor, StoredIcon } from '@internal/icons';
import { BOARD_LIST_GROUP_HEADER_SURFACE_CLASS } from './board-layout';
import { ICON_CATALOG } from '@/ds/components/IconPicker/icon-catalog';
import { ICON_COLOR_STYLES } from '@/ds/components/IconPicker/icon-color-styles';
import { IconKanbanView } from '@/ds/icons/central/IconKanbanView';
import { iconTones } from '@/ds/icons/icon-tones';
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
  resting: { name: 'circle-dashed', color: 'neutral' },
  working: { name: 'progress-half', color: 'blue' },
  terminal: { name: 'circle-check', color: 'green' },
} as const satisfies Record<BoardPhaseKind, IconAppearance>;

/**
 * The icon and color a phase is drawn with: its stored icon, or its kind's default when it has none or
 * names an icon this build does not know. A phase of unknown kind is drawn as resting.
 */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function phaseAppearance({ kind, icon }: PhaseLook): IconAppearance {
  return parseIconAppearance(icon) ?? KIND_APPEARANCES[kind ?? 'resting'] ?? KIND_APPEARANCES.resting;
}

// Classes are written out in full so Tailwind can find them.
const LANE_TINT_CLASSES = {
  neutral: { tint: 'bg-fill-subtle', strongTint: 'bg-fill-strong', gradientFrom: 'from-fill-subtle' },
  red: { tint: 'bg-badge-red-subtle', strongTint: 'bg-badge-red-strong', gradientFrom: 'from-badge-red-subtle' },
  orange: {
    tint: 'bg-badge-orange-subtle',
    strongTint: 'bg-badge-orange-strong',
    gradientFrom: 'from-badge-orange-subtle',
  },
  amber: {
    tint: 'bg-badge-amber-subtle',
    strongTint: 'bg-badge-amber-strong',
    gradientFrom: 'from-badge-amber-subtle',
  },
  green: {
    tint: 'bg-badge-green-subtle',
    strongTint: 'bg-badge-green-strong',
    gradientFrom: 'from-badge-green-subtle',
  },
  cyan: { tint: 'bg-badge-cyan-subtle', strongTint: 'bg-badge-cyan-strong', gradientFrom: 'from-badge-cyan-subtle' },
  blue: { tint: 'bg-badge-blue-subtle', strongTint: 'bg-badge-blue-strong', gradientFrom: 'from-badge-blue-subtle' },
  purple: {
    tint: 'bg-badge-purple-subtle',
    strongTint: 'bg-badge-purple-strong',
    gradientFrom: 'from-badge-purple-subtle',
  },
  pink: { tint: 'bg-badge-pink-subtle', strongTint: 'bg-badge-pink-strong', gradientFrom: 'from-badge-pink-subtle' },
} as const satisfies Record<IconColor, { tint: string; strongTint: string; gradientFrom: string }>;

/** A phase's color as a quiet fill, for a span that stands for the phase. */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function laneTintClass(appearance: IconAppearance): string {
  return LANE_TINT_CLASSES[appearance.color].tint;
}

/** A phase's color as a strong fill, for the span under the pointer. */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function laneStrongTintClass(appearance: IconAppearance): string {
  return LANE_TINT_CLASSES[appearance.color].strongTint;
}

/** Lane headers fade the phase's tint into a band: raised card in dark, a fill in light where card is white. */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function laneHeaderTintClass(appearance: IconAppearance): string {
  return cn(
    BOARD_LIST_GROUP_HEADER_SURFACE_CLASS,
    'bg-linear-to-r to-transparent',
    LANE_TINT_CLASSES[appearance.color].gradientFrom,
  );
}

/** A phase's color as text, for marks drawn in `currentColor`. */
// eslint-disable-next-line react-refresh/only-export-components -- helper intentionally co-located with the components that use it
export function phaseColorClass(appearance: IconAppearance): string {
  return iconTones[ICON_COLOR_STYLES[appearance.color].tone];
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
  const glyph = <Glyph tone={ICON_COLOR_STYLES[appearance.color].tone} className="size-icon-md shrink-0" />;
  if (decorative || !kind) return glyph;
  return (
    <span role="img" aria-label={`${kind} phase`} className="inline-flex shrink-0">
      {glyph}
    </span>
  );
}

/** A board's icon in its color, or the board glyph while it has none or names one this build does not know. */
export function BoardIcon({ icon, className }: { icon?: StoredIcon | null; className?: string }) {
  const appearance = parseIconAppearance(icon);
  if (!appearance) return <IconKanbanView aria-hidden className={className} />;
  const { Glyph } = ICON_CATALOG[appearance.name];
  return <Glyph aria-hidden tone={ICON_COLOR_STYLES[appearance.color].tone} className={className} />;
}
