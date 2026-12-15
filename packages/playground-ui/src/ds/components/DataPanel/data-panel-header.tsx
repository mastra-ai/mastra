import { cn } from '@/lib/utils';

export interface DataPanelHeaderProps {
  className?: string;
  children: React.ReactNode;
  /** The rule under the header. `auto` (default) shows it only when something follows the header in the same
   * parent; `always` draws it anyway, for a header wrapped in another element (a Tabs root, a measuring div) or
   * standing alone over content still loading; `none` leaves it off, for a header that reads as one block with
   * what follows (e.g. a title over its own tab row). */
  divider?: 'auto' | 'always' | 'none';
  /** `false` keeps the heading and the actions on one row: the heading side shrinks instead (a tab list that
   * scrolls). By default the actions drop onto a second row when the panel is too narrow. */
  wrap?: boolean;
  /** Vertical rhythm. `default` matches the app `Header` (40px min, 4px top and bottom); `even` puts 8px above
   * and below (a tab row lining up with a sibling column's 8px grid); `stacked` drops the min height and the
   * bottom padding, for a title sitting 8px under the top edge over its own tab row. */
  spacing?: 'default' | 'even' | 'stacked';
}

export function DataPanelHeader({
  className,
  children,
  divider = 'auto',
  wrap = true,
  spacing = 'default',
}: DataPanelHeaderProps) {
  return (
    <div
      className={cn(
        // Same box as the app `Header`. Optional leading `BackButton`, then the heading
        // (+ inline metadata via `HeaderContent`), then `HeaderActions` pushed to the right edge, ending with `CloseButton`.
        // `flex-wrap` drops the actions onto a second row when the panel is too narrow for one.
        // `gap-0.5` is the slight gap between the back arrow and the heading.
        // `py-1` keeps 28px controls + border within the 40px min height, so the divider
        // lines up with an adjacent app `Header` instead of sitting 1px lower.
        'flex w-full items-center gap-0.5 px-2',
        spacing === 'default' && 'min-h-header-default py-1',
        spacing === 'even' && 'min-h-header-default py-2',
        spacing === 'stacked' && 'pt-2',
        wrap ? 'flex-wrap' : 'flex-nowrap',
        // Bottom border only when something follows the header (i.e. the panel is expanded).
        // When the panel is collapsed and the header is the only child, the border auto-hides.
        // Same edge color as the app `Header` it docks beside.
        divider === 'always' && 'border-b border-surface-rim',
        divider === 'auto' && 'not-last:border-b not-last:border-surface-rim',
        className,
      )}
    >
      {children}
    </div>
  );
}
