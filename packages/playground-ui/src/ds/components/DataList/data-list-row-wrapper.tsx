import { forwardRef } from 'react';
import type { ComponentPropsWithoutRef, KeyboardEvent, MouseEvent } from 'react';
import { DataListRowWrapperContext } from './data-list-row-wrapper-context';
import { dataListOwnTracksRowStyles, dataListRowOuterStyles, dataListRowStateStyles } from './shared';
import type { DataListRowTracks } from './shared';
import { focusRingInset } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

export type DataListRowWrapperProps = ComponentPropsWithoutRef<'div'> & {
  /**
   * Makes the whole wrapper the row's activation target: it becomes focusable
   * (`tabIndex=0` unless overridden, e.g. by `getRowProps`), and a click or
   * Enter on the wrapper itself calls this. Descendants that must not activate
   * the row (the inner link, popover triggers, action buttons) should call
   * `event.stopPropagation()` on their click.
   */
  onSelectRow?: () => void;
  /**
   * A change to the row is in flight (a move, an update): the row dims and shows a wait cursor until it settles.
   * Sets `aria-busy`.
   */
  pending?: boolean;
  /**
   * The row the page was opened for (a deep link): a ring draws the eye to it. Exposed as `data-highlighted`.
   */
  highlighted?: boolean;
  /**
   * `own` lays the row's cells on its own tracks, set with `[--data-list-row-columns:…]` in `className`, instead
   * of the list's `columns`; see `DataListRowTracks`. Defaults to `list`.
   */
  tracks?: DataListRowTracks;
};

/**
 * Grid wrapper used to host a leading or trailing cell (e.g. a selection
 * checkbox or row actions) alongside a `DataList.RowButton` / `RowLink`.
 *
 * Without `onSelectRow` it is non-interactive: hover/focus/click only apply to
 * the nested row primitive. With `onSelectRow` the wrapper itself becomes the
 * click / Enter target so the entire row (including trailing cells) activates.
 * For standalone interactive rows, use `DataList.RowButton` directly.
 *
 * Carries the `.data-list-row` marker so root-level row styling behaves the
 * same in wrapped and standalone rows.
 */
export const DataListRowWrapper = forwardRef<HTMLDivElement, DataListRowWrapperProps>(
  (
    { children, className, onSelectRow, onClick, onKeyDown, tabIndex, pending, highlighted, tracks = 'list', ...rest },
    ref,
  ) => {
    const isSelectable = onSelectRow !== undefined;

    const handleClick = (event: MouseEvent<HTMLDivElement>) => {
      onClick?.(event);
      if (!isSelectable || event.defaultPrevented) return;
      onSelectRow();
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      onKeyDown?.(event);
      if (!isSelectable || event.defaultPrevented) return;
      // Only when the wrapper itself is focused. A focused descendant (the
      // link) receiving Enter fires its own native click; handling it here too
      // would activate the row twice.
      if (event.key === 'Enter' && event.target === event.currentTarget) {
        event.preventDefault();
        onSelectRow();
      }
    };

    return (
      <DataListRowWrapperContext.Provider value>
        <div
          ref={ref}
          tabIndex={tabIndex ?? (isSelectable ? 0 : undefined)}
          className={cn(
            tracks === 'list' && 'grid grid-cols-subgrid gap-0',
            ...dataListRowOuterStyles,
            ...dataListRowStateStyles,
            // After the outer styles: an own-tracks row is taller than a list row.
            tracks === 'own' && dataListOwnTracksRowStyles,
            isSelectable && cn('cursor-pointer', focusRingInset),
            pending && 'cursor-wait opacity-70',
            highlighted && 'ring-2 ring-warning-indicator/60 ring-offset-2 ring-offset-background',
            className,
          )}
          aria-busy={pending || undefined}
          data-highlighted={highlighted || undefined}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          {...rest}
        >
          {children}
        </div>
      </DataListRowWrapperContext.Provider>
    );
  },
);

DataListRowWrapper.displayName = 'DataListRowWrapper';
