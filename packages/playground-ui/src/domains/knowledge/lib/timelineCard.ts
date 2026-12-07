/** Sizes of a timeline card in the graph, so the graph can lay it out and end lines on its rows. */
export const TIMELINE_CARD_WIDTH = 288;
export const TIMELINE_CARD_HEADER = 56;
export const TIMELINE_CARD_ROW = 36;
export const TIMELINE_CARD_FOOTER = 44;
/** The card's outline, on every side. */
export const TIMELINE_CARD_BORDER = 2;
/** The rules above and below the rows. */
export const TIMELINE_CARD_RULE = 1;

export function timelineCardHeight(rows: number) {
  return (
    2 * TIMELINE_CARD_BORDER +
    TIMELINE_CARD_HEADER +
    2 * TIMELINE_CARD_RULE +
    Math.max(rows, 1) * TIMELINE_CARD_ROW +
    TIMELINE_CARD_FOOTER
  );
}

/** Where row `index`'s middle sits, measured from the card's outer top edge. Lines to the row end here. */
export function timelineCardRowY(index: number) {
  return (
    TIMELINE_CARD_BORDER + TIMELINE_CARD_HEADER + TIMELINE_CARD_RULE + index * TIMELINE_CARD_ROW + TIMELINE_CARD_ROW / 2
  );
}

/** The dot where a row's lines leave the card, and where a line ends on the page it reaches. */
export const TIMELINE_PORT_SIZE = 10;
/** The canvas-coloured ring round each dot, so it stands apart from the outline or rim it sits on. */
export const TIMELINE_PORT_RING = 2;
