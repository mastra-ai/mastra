/**
 * The inset of an overlay surface (Popover, HoverCard) from its edges to its content. `menu` insets a list of
 * options 4px, like a DropdownMenu. `flush` leaves the edges to content that brings its own inset: a calendar, a
 * ScrollArea, a Command, a header with a rule under it.
 */
export type OverlayPadding = 'default' | 'menu' | 'flush';

export const overlayPadding: Record<OverlayPadding, string> = {
  default: 'p-3',
  menu: 'p-1',
  flush: 'p-0',
};
