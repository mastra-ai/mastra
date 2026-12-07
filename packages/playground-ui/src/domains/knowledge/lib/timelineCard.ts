/** Sizes of a timeline card in the graph, so the graph can lay it out and end lines on its rows. */
export const TIMELINE_CARD_WIDTH = 288;
export const TIMELINE_CARD_HEADER = 56;
export const TIMELINE_CARD_ROW = 36;
export const TIMELINE_CARD_FOOTER = 44;

export function timelineCardHeight(rows: number) {
  return TIMELINE_CARD_HEADER + Math.max(rows, 1) * TIMELINE_CARD_ROW + TIMELINE_CARD_FOOTER;
}

/** Where row `index` sits, measured from the card's top. Lines to the row end at its middle. */
export function timelineCardRowY(index: number) {
  return TIMELINE_CARD_HEADER + index * TIMELINE_CARD_ROW + TIMELINE_CARD_ROW / 2;
}
