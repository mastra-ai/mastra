import { dataListOwnTracksRowStyles } from '@/ds/components/DataList';
import { focusRing } from '@/ds/primitives/transitions';

export const BOARD_LAYOUTS = ['board', 'list'] as const;
export type BoardLayout = (typeof BOARD_LAYOUTS)[number];

export const DEFAULT_BOARD_LAYOUT: BoardLayout = 'list';

export const BOARD_LAYOUT_QUERY = 'layout';

function isBoardLayout(value: string): value is BoardLayout {
  return BOARD_LAYOUTS.some(layout => layout === value);
}

export function boardLayoutFromParams(params: URLSearchParams): BoardLayout {
  const value = params.get(BOARD_LAYOUT_QUERY);
  return value && isBoardLayout(value) ? value : DEFAULT_BOARD_LAYOUT;
}

export function boardLayoutParams(current: URLSearchParams, layout: BoardLayout): URLSearchParams {
  const next = new URLSearchParams(current);
  if (layout === DEFAULT_BOARD_LAYOUT) next.delete(BOARD_LAYOUT_QUERY);
  else next.set(BOARD_LAYOUT_QUERY, layout);
  return next;
}

/** Shared with loading placeholders so cards and rows occupy the same space. */
export const BOARD_CARD_LAYOUT_CLASS =
  'relative flex min-h-36 flex-col gap-3 rounded-card border border-surface-rim bg-fill-subtle p-2';

// A list row's own tracks (`DataList.RowWrapper tracks="own"`). The icon track fits a source icon plus an attached
// PR icon (2 × 1rem + gap-1.5) so titles line up across rows. The last track fits the widest timestamp, "just now".
export const BOARD_LIST_ROW_TRACKS =
  '[--data-list-row-columns:2.375rem_minmax(0,1fr)_var(--spacing-avatar-sm)_2.625rem] max-sm:[--data-list-row-columns:2.375rem_minmax(0,1fr)_auto]';

/** A loading placeholder for a list row, on the same tracks. */
export const BOARD_LIST_ROW_LAYOUT_CLASS = `${dataListOwnTracksRowStyles} ${BOARD_LIST_ROW_TRACKS}`;

export const BOARD_LIST_GROUP_HEADER_LAYOUT_CLASS = 'mt-1 mb-2 flex min-h-7 items-center gap-2 rounded-full pr-1';

/** The pill around a phase's icon and name, whose icon lines up with the icons of the list rows under it. */
export const PHASE_HEADING_PILL_LAYOUT_CLASS = 'flex h-7 min-w-0 items-center gap-2 rounded-full px-3';

export const BOARD_SCROLL_SURFACE_CLASS =
  '[container-type:inline-size] m-px min-h-0 min-w-0 flex-1 [scrollbar-gutter:stable] overflow-auto overscroll-x-contain rounded-[calc(var(--studio-frame-radius,1.125rem)-1px)] lg:overscroll-x-auto';

/** A small inline link to a related card or an upstream issue; sits above the card's stretched link. */
export const RELATED_ITEM_LINK_CLASS = `hover:text-foreground relative z-10 flex w-fit max-w-full items-center gap-1 rounded-sm hover:underline ${focusRing}`;
