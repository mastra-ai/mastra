import { cn } from '@/lib/utils';

export interface DataPanelHeaderProps {
  className?: string;
  children: React.ReactNode;
  /** Always draws the rule under the header. By default it shows only when something follows the header in the
   * same parent, so a header wrapped in another element (a Tabs root, a measuring div) or standing alone over
   * content still loading needs it. */
  divided?: boolean;
  /** `false` keeps the heading and the actions on one row: the heading side shrinks instead (a tab list that
   * scrolls). By default the actions drop onto a second row when the panel is too narrow. */
  wrap?: boolean;
}

export function DataPanelHeader({ className, children, divided = false, wrap = true }: DataPanelHeaderProps) {
  return (
    <div
      className={cn(
        // Same box as the app `Header`. Leading `CloseButton`, then the heading
        // (+ inline metadata via `HeaderContent`), then `HeaderActions` pushed to the right edge.
        // `flex-wrap` drops the actions onto a second row when the panel is too narrow for one.
        // `gap-0.5` is the slight gap between the close arrow and the heading.
        // `py-1` keeps 28px controls + border within the 40px min height, so the divider
        // lines up with an adjacent app `Header` instead of sitting 1px lower.
        'flex min-h-header-default w-full items-center gap-0.5 px-2 py-1',
        wrap ? 'flex-wrap' : 'flex-nowrap',
        // Bottom border only when something follows the header (i.e. the panel is expanded).
        // When the panel is collapsed and the header is the only child, the border auto-hides.
        // Same edge color as the app `Header` it docks beside.
        divided ? 'border-b border-surface-rim' : 'not-last:border-b not-last:border-surface-rim',
        className,
      )}
    >
      {children}
    </div>
  );
}
