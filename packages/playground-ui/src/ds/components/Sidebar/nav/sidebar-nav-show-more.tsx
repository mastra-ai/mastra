import type { ComponentProps } from 'react';
import type { SidebarState } from '../root/sidebar-context';
import { useMaybeSidebarState } from '../root/sidebar-context';
import { navItemLayoutClasses } from './sidebar-nav-item-classes';
import { BUTTON_LOADING_PROPS, ButtonIcon, buttonLoadingClassName } from '@/ds/components/Button/Button';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { textStyle } from '@/ds/primitives/text';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

type ShowMoreButtonProps = Omit<ComponentProps<'button'>, 'children' | 'onClick'> & {
  state?: SidebarState;
};

/** Folds a list the page already holds to its first rows, and unfolds it. */
type FoldProps = ShowMoreButtonProps & {
  foldedCount: number;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  /**
   * `inline` (default) is a short caption under the list. `row` takes a nav row's height with a small ellipsis in the
   * icon slot, so its label lines up with the rows' labels above it.
   */
  variant?: 'inline' | 'row';
  /** The id of the rows it shows and hides, for `aria-controls`. */
  controls?: string;
};

/** Loads the next page of a list whose length isn't known yet. Always a `row`. */
type LoadMoreProps = ShowMoreButtonProps & {
  variant: 'row';
  /** What loads, e.g. "Show older threads". */
  label: string;
  onLoadMore: () => void;
  /** Same as Button's `loading`: a loader takes the ellipsis's place and clicks do nothing. */
  loading?: boolean;
};

export type SidebarNavShowMoreProps = FoldProps | LoadMoreProps;

export function SidebarNavShowMore(props: SidebarNavShowMoreProps) {
  const context = useMaybeSidebarState();
  const state = props.state ?? context?.state ?? 'default';
  if (state === 'collapsed') return null;

  if ('onLoadMore' in props) {
    const { label, onLoadMore, loading, variant: _variant, state: _state, ...buttonProps } = props;
    return (
      <ShowMoreRow {...buttonProps} loading={loading} onClick={onLoadMore}>
        {label}
      </ShowMoreRow>
    );
  }

  const {
    foldedCount,
    expanded,
    onExpandedChange,
    variant = 'inline',
    controls,
    state: _state,
    className,
    ...buttonProps
  } = props;
  if (foldedCount <= 0) return null;

  const label = expanded ? 'Show less' : `Show ${foldedCount} more`;
  const toggle = {
    'aria-expanded': expanded,
    'aria-controls': controls,
    onClick: () => onExpandedChange(!expanded),
  };

  if (variant === 'row') {
    return (
      <ShowMoreRow className={className} {...toggle} {...buttonProps}>
        {label}
      </ShowMoreRow>
    );
  }

  return (
    <button
      type="button"
      {...toggle}
      className={cn(
        textStyle({ variant: 'caption', tone: 'muted' }),
        'self-start rounded-md pl-(--sidebar-inside) text-left hover:text-foreground',
        focusRing,
        className,
      )}
      {...buttonProps}
    >
      {label}
    </button>
  );
}

function ShowMoreRow({
  loading,
  className,
  children,
  ...props
}: Omit<ComponentProps<'button'>, 'children'> & { loading?: boolean; children: string }) {
  const glyph = <IconDotGrid1x3Horizontal className="!size-icon-xs" />;
  const classes = cn(
    navItemLayoutClasses({}),
    // A step quieter than the rows it adds to, brightening on hover like them.
    'group/show-more rounded-lg text-subtle-foreground hover:bg-fill-subtle hover:text-foreground',
    className,
  );
  return (
    <button
      type="button"
      className={loading ? buttonLoadingClassName(classes) : classes}
      {...props}
      {...(loading ? BUTTON_LOADING_PROPS : undefined)}
    >
      {/* A small glyph centred in the row icon's box, so the label starts where the rows' labels do. */}
      <span
        aria-hidden="true"
        className="flex size-icon-md shrink-0 items-center justify-center text-hint-icon group-hover/show-more:text-icon"
      >
        {loading ? (
          <ButtonIcon size="sm" loading>
            {glyph}
          </ButtonIcon>
        ) : (
          glyph
        )}
      </span>
      <span className="truncate">{children}</span>
    </button>
  );
}
