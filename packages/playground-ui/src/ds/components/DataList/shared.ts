import { focusRingInset } from '@/ds/primitives/transitions';

/**
 * Row-level styling for the element that participates in the row sibling
 * chain — applied to `DataList.RowButton` / `DataList.RowLink` when used
 * standalone, and to `DataList.RowWrapper` when used as a shell around them.
 *
 * Carries the `.data-list-row` marker class the root styles target.
 */
export const dataListRowOuterStyles = [
  'group/data-list-row data-list-row col-span-full relative min-h-9',
  // The row surface is a `before` pseudo at `-z-2`, under the hover layer
  // (`after`, `-z-1`) and the row content. The row element itself stays
  // transparent so tones (error, info) tint on top of both.
  "before:absolute before:inset-0 before:-z-2 before:rounded-[inherit] before:bg-row before:content-['']",
] as const;

/**
 * Interactive state fills for the outer row element. Applied to standalone
 * `RowButton` / `RowLink` and to `RowWrapper`. The `has-*` forms let a wrapper
 * mirror the tone of the interactive row nested inside it.
 *
 * Hover lights an `after` layer between the row surface and its content, and
 * switches instantly. Rows are sunken wells (`--row`) inside
 * the card panel, whose material also shows through the 1px gaps between them,
 * so a resting tone steps to `--surface-panel` — the opaque twin of a `--fill`
 * rung over the well — rather than to `--card`, which would make a selected row
 * the exact colour of the separators around it. Pressed rises a full `--fill`
 * rung, the same rung a resting control carries, and error sits on the row
 * element itself so it reads on top of the hover layer.
 */
export const dataListRowStateStyles = [
  // `data-list-row-interactive` lets the root light a hovered row's opaque sticky cell.
  "data-list-row-interactive after:pointer-events-none after:absolute after:inset-0 after:-z-1 after:rounded-[inherit] after:content-['']",
  'not-disabled:hover:after:bg-fill-subtle',
  'active:bg-fill',
  'focus-visible:bg-surface-panel has-focus-visible:bg-surface-panel',
  'data-featured:before:bg-surface-panel has-data-featured:before:bg-surface-panel has-data-selected:before:bg-surface-panel',
  'data-[variant=error]:bg-destructive-subtle has-data-[variant=error]:bg-destructive-subtle data-[variant=error]:active:bg-destructive-subtle-active has-data-[variant=error]:active:bg-destructive-subtle-active',
  // Info is a faint translucent tint on the row element, so the surface below it (resting or selected) and the
  // hover layer still read through.
  'data-[variant=info]:bg-info-subtle/50 has-data-[variant=info]:bg-info-subtle/50',
] as const;

/**
 * Layout and focus for the interactive element. The background lives on the
 * outer row element so it sits inside the root surface.
 */
export const dataListRowInteractiveStyles = [
  'grid grid-cols-subgrid gap-4 px-3 cursor-pointer',
  focusRingInset,
] as const;

export const dataListRowStyles = [
  ...dataListRowInteractiveStyles,
  ...dataListRowOuterStyles,
  ...dataListRowStateStyles,
] as const;

export const dataListRowStaticStyles = ['grid grid-cols-subgrid gap-4 px-3', ...dataListRowOuterStyles] as const;

/**
 * Where a row's cells sit.
 *
 * - `list` (default): on the list's `columns`, so each column lines up down the list.
 * - `own`: on the row's own tracks, read from `--data-list-row-columns` (a grid template, which may change per
 *   breakpoint), so one wide badge or action never narrows every other row's title. Each such row is a tile of its
 *   own: rounded, at least 40px tall, 12px between tracks and 4px between lines when its cells stack. On a phone,
 *   where such a row usually stacks its cells, it gets 8px above and below.
 */
export type DataListRowTracks = 'list' | 'own';

/** A row on its own tracks; also what a placeholder for one wears, so the two take the same room. */
export const dataListOwnTracksRowStyles =
  'grid grid-cols-(--data-list-row-columns) min-h-10 items-center gap-x-3 gap-y-1 rounded-lg px-3 py-1 max-sm:py-2';

/**
 * Row actions that stay out of the way until the row is hovered or focused.
 * Opacity, not display, so the column keeps its width and nothing shifts. A
 * coarse pointer never hovers, so there they stay visible — hidden controls
 * that still take taps would be worse than no reveal at all.
 */
export const dataListRowActionRevealStyles =
  'opacity-0 pointer-coarse:opacity-100 group-focus-within/data-list-row:opacity-100 group-hover/data-list-row:opacity-100';

export type DataListSticky = 'start';

/**
 * Where a column's content sits across its track. Give the column's header cell and every body cell the same
 * value, so the title stays over its values: `end` for figures read by magnitude, `center` for a short mark
 * (a check, a count, a badge, an icon button).
 */
export type DataListAlign = 'start' | 'center' | 'end';

/** Header cells lay their content out as a flex row. */
export const dataListTopCellAlignStyles: Record<DataListAlign, string> = {
  start: '',
  center: 'justify-center text-center',
  end: 'justify-end text-end',
};

/** Body cells are a one-track grid, so their items are placed with `justify-items`. */
export const dataListCellAlignStyles: Record<DataListAlign, string> = {
  start: '',
  center: 'justify-items-center text-center',
  end: 'justify-items-end text-end',
};

/**
 * A cell clips what overflows its column. One that holds a control (a link, a button, a menu or tooltip trigger)
 * stops clipping, so the control's focus ring and hover fill show in full; its content has to fit the column.
 */
export const dataListInteractiveCellStyles = 'overflow-visible';

export const dataListStickyStartStyles = [
  'data-list-sticky-start sticky left-0 z-10 isolate self-stretch overflow-visible',
] as const;

/** Tone for a single row. Exposed as `data-variant`; `error` tints the row red, `info` tints it blue to set it apart. */
export type DataListRowVariant = 'default' | 'error' | 'info';

/**
 * Layout/state modifiers shared by interactive row primitives
 * (`DataList.RowButton`, `DataList.RowLink`).
 */
export type DataListRowSharedProps = {
  /** Row tone — exposed on the element as `data-variant`. */
  variant?: DataListRowVariant;
  /**
   * Place the row starting at this column line. Defaults to column 1. Use
   * when the row sits beside a leading cell that owns column 1.
   */
  colStart?: number;
  /**
   * Place the row ending at this column line (use negative values to count
   * from the end, e.g. `-2`). Defaults to `-1` (the last line). Use when the
   * row sits beside a trailing cell that owns the last column.
   */
  colEnd?: number;
  /**
   * Mark the row as featured (e.g. the row whose detail is open in a side
   * panel). Exposed on the element as `data-featured` and tints the row.
   */
  featured?: boolean;
};

/** Split a grid-template-columns string on top-level whitespace only, so `minmax(0, 10rem)` stays one track. */
export function splitColumns(columns: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of columns) {
    if (char === '(' || char === '[') depth++;
    if (char === ')' || char === ']') depth--;
    if (/\s/.test(char) && depth === 0) {
      if (current) parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * The template's columns, with `repeat(3, auto)` written out and line names (`[start]`) left out. `auto-fill` and
 * `auto-fit` depend on the list's width, so they count as one.
 */
export function expandColumns(columns: string): string[] {
  return splitColumns(columns).flatMap(part => {
    if (part.startsWith('[')) return [];
    if (!part.startsWith('repeat(')) return [part];
    const comma = part.indexOf(',');
    const count = Number(part.slice('repeat('.length, comma));
    if (!Number.isInteger(count)) return [part];
    const tracks = expandColumns(part.slice(comma + 1, -1));
    return Array.from({ length: count }, () => tracks).flat();
  });
}
