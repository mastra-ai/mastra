// Vertical rhythm. How close two stacked things sit says how much they belong together, so each
// relationship has one distance, whichever component draws it. These are the roles of the spacing ladder
// (Foundations / Shape) as classes. A part spaced by a margin rather than a gap keeps the same distance.

/** Lines of one item: a name over its note ("Ada Park" over "ada@acme.dev"). 2px. */
export const itemLinesGap = 'gap-0.5';

/** A title over its description, or a label over its reading: a card, a field, a step, a stat. 4px. */
export const titleGap = 'gap-1';

/** The items of a list, one under the other. 12px. */
export const listItemsGap = 'gap-3';

/** Blocks inside a card or a panel: fields, a list, a chart, a table. 16px. */
export const blocksGap = 'gap-4';

// One-line rows stacked in a column (the choices of a RadioGroup, the facts of a KeyValueList or
// DataKeysAndValues) sit on one 28px pitch, so two such lists in the same card read at one rhythm:
// 20px lines of text with 8px of air between them. Rows as tall as their line of text take the whole
// 8px as the gap. Rows that can hold a chip or a small control are 24px tall instead, 4px apart.

/** Between rows that are one line of text (20px), such as radio choices. */
export const stackedLinesGap = 'gap-y-2';

/** Between rows built from `stackedRowHeight`. */
export const stackedRowsGap = 'gap-y-1';

/** One row that may hold a chip or a small control beside its text. */
export const stackedRowHeight = 'min-h-6';
