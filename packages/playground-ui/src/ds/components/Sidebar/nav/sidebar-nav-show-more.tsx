import type { ComponentProps } from 'react';
import type { SidebarState } from '../root/sidebar-context';
import { useMaybeSidebarState } from '../root/sidebar-context';
import { navItemLayoutClasses } from './sidebar-nav-item-classes';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { textStyle } from '@/ds/primitives/text';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

export type SidebarNavShowMoreProps = Omit<ComponentProps<'button'>, 'children' | 'onClick'> & {
  foldedCount: number;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  state?: SidebarState;
  /**
   * `inline` (default) is a short caption under the list. `row` takes a nav row's height with a small ellipsis in the
   * icon slot, so its label lines up with the rows' labels above it.
   */
  variant?: 'inline' | 'row';
  /** The id of the rows it shows and hides, for `aria-controls`. */
  controls?: string;
};

export function SidebarNavShowMore({
  foldedCount,
  expanded,
  onExpandedChange,
  state: stateProp,
  variant = 'inline',
  controls,
  className,
  ...props
}: SidebarNavShowMoreProps) {
  const context = useMaybeSidebarState();
  const state = stateProp ?? context?.state ?? 'default';
  if (state === 'collapsed' || foldedCount <= 0) return null;

  const label = expanded ? 'Show less' : `Show ${foldedCount} more`;

  if (variant === 'row') {
    return (
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={controls}
        onClick={() => onExpandedChange(!expanded)}
        className={cn(
          navItemLayoutClasses({}),
          // A step quieter than the rows it adds to, brightening on hover like them.
          'group/show-more rounded-lg text-subtle-foreground hover:bg-fill-subtle hover:text-foreground',
          className,
        )}
        {...props}
      >
        {/* A small glyph centred in the row icon's box, so the label starts where the rows' labels do. */}
        <span
          aria-hidden="true"
          className="flex size-icon-md shrink-0 items-center justify-center text-hint-icon group-hover/show-more:text-icon"
        >
          <IconDotGrid1x3Horizontal className="!size-icon-xs" />
        </span>
        <span className="truncate">{label}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={() => onExpandedChange(!expanded)}
      className={cn(
        textStyle({ variant: 'caption', tone: 'muted' }),
        'self-start rounded-md pl-(--sidebar-inside) text-left hover:text-foreground',
        focusRing,
        className,
      )}
      {...props}
    >
      {label}
    </button>
  );
}
