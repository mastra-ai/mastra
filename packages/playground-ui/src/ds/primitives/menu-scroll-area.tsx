import * as React from 'react';

import { ScrollArea, ScrollAreaViewport } from '@/ds/components/ScrollArea';
import type { ScrollAreaViewportProps } from '@/ds/components/ScrollArea';
import { cn } from '@/lib/utils';

// For a popup that scrolls its items through `MenuScrollArea`: the popup only clips, and its
// padding moves inside the scrolled content, so the scrollbar runs along the popup's edge with
// its ends pulled clear of the corners (`scrollbar-inset-xl` in `menuPopupClass`).
export const menuScrollPopupClass = 'flex flex-col overflow-hidden p-0';

type MenuScrollAreaProps = {
  /** `sm` pairs with a `rounded-md` popup: tighter padding. */
  size?: 'default' | 'sm';
  /** A height cap of its own, for a list under a search field or in a popover. */
  maxHeight?: string;
  /** `false` when the children bring their own padding, e.g. a Combobox's list. */
  padded?: boolean;
  /** Renders the scrolling element as the library's list, e.g. `<SelectPrimitive.List />`. */
  viewportRender?: ScrollAreaViewportProps['render'];
  /** The scrolling element, for a popup that moves its own highlight into view. */
  viewportRef?: ScrollAreaViewportProps['ref'];
  children?: React.ReactNode;
};

/**
 * The scrolling body of every popup list (DropdownMenu, ContextMenu, Select, Combobox, FilterBar,
 * PropertyFilter): a ScrollArea instead of native overflow, so the scrollbar matches the rest of
 * the app and stays clear of the rounded corners, and the edges fade while there is more to scroll.
 *
 * The root and viewport take the popup's `max-height` (`inherit`), so a popup capped by
 * `menuPopupClass` or by a call site's `max-h-*` scrolls at that height. `h-full` lets the
 * body fill a popup whose height is set outright (Select aligned with its trigger).
 * Flex shrinking also keeps the viewport within the space left by a fixed popup header.
 */
export function MenuScrollArea({
  size = 'default',
  maxHeight,
  padded = true,
  viewportRender,
  viewportRef,
  children,
}: MenuScrollAreaProps) {
  return (
    <ScrollArea className="flex h-full max-h-[inherit] min-h-0 flex-col" maxHeight={maxHeight}>
      {/* Keeps a row scrolled into view by the keyboard clear of the 2rem edge fade. */}
      <ScrollAreaViewport ref={viewportRef} className="max-h-[inherit] min-h-0 scroll-py-8" render={viewportRender}>
        {/* A one-column grid stacks rows like a block, and lets a row share a cell with another
            (Tabs' overflow menu lays each tab's close button over its row). `minmax(0,1fr)` keeps
            long rows truncating instead of widening the popup. */}
        {padded ? (
          <div className={cn('grid grid-cols-[minmax(0,1fr)]', size === 'sm' ? 'p-0.5' : 'p-1')}>{children}</div>
        ) : (
          children
        )}
      </ScrollAreaViewport>
    </ScrollArea>
  );
}
