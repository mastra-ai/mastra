import type { CSSProperties } from 'react';
import { overlaySurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';
import './panel-reveal.css';

const COLUMN_REM = 44;
const GUTTER_REM = 1.5;
const EDGE_REM = 0.5;
const CARD_MIN_REM = 21;
const CARD_MAX_REM = 34;
/** With the workspace open the chat keeps its column where there is room for both, else it gives way down to this. */
const COLUMN_MIN_REM = 25;
const EXPLORER_MIN_REM = 60;
const EXPLORER_MAX_REM = 90;

// JS gates mounts at the two container thresholds; CSS below owns the panel geometry.
export const DOCK_MIN_REM = COLUMN_REM + 2 * GUTTER_REM + 2 * EDGE_REM + CARD_MIN_REM;
export const RAIL_MIN_REM = 58;

type CardWidthStyle = CSSProperties & { '--workspace-card-max': string };
type ThreadGeometryStyle = CardWidthStyle & {
  '--workspace-card-min': string;
  '--workspace-explorer-min': string;
  '--workspace-explorer-max': string;
  '--thread-column': string;
  '--thread-column-min': string;
  '--thread-gutter': string;
  '--thread-edge': string;
  '--thread-scrollbars': string;
};

export const cardWidthStyle: CardWidthStyle = { '--workspace-card-max': `${CARD_MAX_REM}rem` };

export const threadGeometryStyle = (scrollbarGutters: number): ThreadGeometryStyle => ({
  ...cardWidthStyle,
  '--workspace-card-min': `${CARD_MIN_REM}rem`,
  '--workspace-explorer-min': `${EXPLORER_MIN_REM}rem`,
  '--workspace-explorer-max': `${EXPLORER_MAX_REM}rem`,
  '--thread-column': `${COLUMN_REM}rem`,
  '--thread-column-min': `${COLUMN_MIN_REM}rem`,
  '--thread-gutter': `${GUTTER_REM}rem`,
  '--thread-edge': `${EDGE_REM}rem`,
  '--thread-scrollbars': `${scrollbarGutters}px`,
});

/** `cqw`, not `%`: a percentage would resolve in whichever box reads the variable. */
export const threadGeometryClass = [
  '[--workspace-room:calc(100cqw-2*var(--thread-gutter)-2*var(--thread-edge)-var(--thread-scrollbars))]',
  '[--workspace-files-card:min(var(--workspace-card-max),calc(var(--workspace-room)-var(--thread-column)))]',
  '[--workspace-explorer-card:min(var(--workspace-explorer-max),max(calc(var(--workspace-room)-var(--thread-column)),min(var(--workspace-explorer-min),calc(var(--workspace-room)-var(--thread-column-min)))))]',
].join(' ');
export const chatColumnClass = '[--chat-column:var(--thread-column)] [--chat-edge:var(--thread-edge)]';

/** Concentric with the pill rows it wraps: their radius (`h-control-sm` ÷ 2) plus the
 * 6px inset (`p-1.5`) and the 1px border that sit between them and the card edge. */
export const cardRadiusClass = 'rounded-[calc(var(--spacing-control-sm)/2+7px)]';

/** A percentage, not a length: a taller window then moves the card without restarting its height transition. */
export const cardHeightClass = {
  compact: 'h-auto',
  /** The workspace beside the chat. */
  full: 'h-full',
  /** The workspace over the whole window. */
  expanded: 'h-full',
};

/** One card of the panel's stack. */
export const panelCardClass = cn('pointer-events-auto shrink-0', overlaySurfaceStyle, cardRadiusClass);

/** The panel's cards in one column no taller than `--panel-room`, whatever grows inside them. The gaps between
 * them stay out of the way of what is behind. */
const panelStackClass = 'flex flex-col gap-3';

/** `cqh` of the page header's layer, which spans the page. The host sets `--chat-header-top` on
 * that layer; without a header there is no inset to leave. */
export const cardTrackClass = `${panelStackClass} [--panel-room:calc(100cqh-2*var(--chat-header-top,0px))] [[data-panel-expanded]_&]:[--panel-room:calc(100dvh-env(safe-area-inset-top))] h-(--panel-room)`;

/** The cards under the first one: they keep their height while the first gives way and scrolls, until it is
 * down to 10rem. Only then do they give way too, never below their header rows. */
export const sidePanelsClass =
  'flex min-h-0 shrink-0 flex-col gap-3 empty:hidden max-h-[max(6.25rem,calc(var(--panel-room)-10rem))]';

export type WorkspacePanelSize = keyof typeof cardHeightClass;

/** Base UI sets `--available-height` on the popup's positioner: the room between the trigger and the window's edge. */
export const popoverTrackClass = `${panelStackClass} [--panel-room:min(40rem,80vh,var(--available-height,80vh))] max-h-(--panel-room)`;

export const popoverWidthClass: Record<WorkspacePanelSize, string> = {
  compact: 'w-[min(var(--workspace-card-max),calc(100vw-1.5rem))]',
  full: 'w-[min(60rem,calc(100vw-1.5rem))]',
  expanded: 'w-[min(60rem,calc(100vw-1.5rem))]',
};

/** A length where the dock takes a percentage: the popup is as tall as its cards, so it has no height to share. */
export const popoverCardHeightClass: Record<WorkspacePanelSize, string> = {
  compact: 'h-auto',
  full: 'h-(--panel-room)',
  expanded: 'h-(--panel-room)',
};

export const treeRowContainmentClass = '[content-visibility:auto] [contain-intrinsic-size:auto_1.75rem]';

export { overviewClass } from '../../session-layout';

/** Read through descendant selectors: a variable or `group-*` variant on this box would restyle the whole transcript. */
export const panelStateAttributes = ({
  docked,
  moved,
  size,
}: {
  docked: boolean;
  moved: boolean;
  size?: WorkspacePanelSize;
}) => ({
  'data-panel-docked': docked || undefined,
  'data-panel-moved': moved || undefined,
  'data-panel-explorer': (docked && (size === 'full' || size === 'expanded')) || undefined,
  'data-panel-expanded': (docked && size === 'expanded') || undefined,
});

// Instant until the panel first moves: the first measurement follows a layout, and would unfold the panel on page load.
const motionClock =
  'duration-0 [[data-panel-moved]_&]:duration-(--resize-dur) ease-(--resize-ease) motion-reduce:transition-none';

/**
 * Only `--panel-reveal`, `--panel-explore` and `--panel-expand` transition; geometry is those times live sizes, so a
 * resize mid-motion never cancels it. `--panel-width` is the card's width between its two sizes beside the chat.
 */
export const panelRevealClass = [
  '[[data-panel-docked]_&]:[--panel-reveal:1] [[data-panel-explorer]_&]:[--panel-explore:1] [[data-panel-expanded]_&]:[--panel-expand:1]',
  '[--panel-width:calc(var(--workspace-files-card)+var(--panel-explore)*(var(--workspace-explorer-card)-var(--workspace-files-card)))]',
  '[transition-property:--panel-reveal,--panel-explore,--panel-expand]',
  motionClock,
].join(' ');

/** The card from its folded pill to its width beside the chat, then over the whole window. */
export const cardRevealClass =
  'w-[calc(100%+var(--panel-reveal)*(var(--panel-width)+var(--panel-expand)*(100vw-var(--panel-width))-100%))]';

/** Laid out at the size the card is heading to, so the content doesn't reflow with every frame on the way there. */
export const cardContentWidthClass = cn(
  // Floored at the dock threshold's width: folded, the content keeps one layout however the chat resizes.
  'w-[max(var(--workspace-files-card),var(--workspace-card-min))]',
  '[[data-panel-explorer]:not([data-panel-expanded])_&]:w-(--workspace-explorer-card)',
  '[[data-panel-expanded]_&]:w-screen',
);

export const reservedSpaceClass = {
  viewport: `${panelRevealClass} pe-[calc(var(--chat-edge)+var(--chat-inset-end)+var(--panel-reveal)*(var(--panel-width)+2*var(--thread-gutter)))]`,
  header: `${panelRevealClass} pe-[calc(--spacing(3)+var(--panel-reveal)*(var(--panel-width)+var(--thread-gutter)))]`,
  dock: `${panelRevealClass} left-[calc(var(--panel-reveal)*(var(--panel-width)+var(--thread-gutter)))]`,
  page: `${panelRevealClass} pe-[calc(var(--panel-reveal)*(var(--panel-width)+2*var(--thread-gutter)))]`,
};

/** Expanded, the dock leaves the page for the window's corner, so its card and its buttons fill the window together. */
export const dockPositionClass = cn(
  'relative',
  '[[data-panel-expanded]_&]:fixed [[data-panel-expanded]_&]:right-(--dock-overhang) [[data-panel-expanded]_&]:left-auto',
  '[[data-panel-expanded]_&]:top-[calc(env(safe-area-inset-top)+var(--dock-overhang))]',
);

export const cardMotionClass = `${motionClock} data-resized:duration-(--resize-dur)`;
