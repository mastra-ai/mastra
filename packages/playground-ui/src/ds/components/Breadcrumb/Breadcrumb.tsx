import React from 'react';

import { Icon } from '../../icons/Icon';
import { Skeleton } from '@/ds/components/Skeleton';
import { IconChevronGrabberVertical } from '@/ds/icons/central/IconChevronGrabberVertical';
import { PopupAnchorProvider } from '@/ds/primitives/popup-anchor';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { quietTextHover, quietTextHoverInGroup } from '@/ds/primitives/typography';
import { cn } from '@/lib/utils';

export interface BreadcrumbProps {
  children?: React.ReactNode;
  label?: string;
  className?: string;
  listClassName?: string;
  /**
   * Lines the first crumb's label up with the content above and below it (a card's title, a page's heading).
   * A crumb has its own padding, so its label otherwise starts 8px in from the edge; `flush`
   * pulls the list back by that padding and lets the hover tint reach into the gutter.
   */
  flush?: boolean;
}

export const Breadcrumb = ({ children, label, className, listClassName, flush = false }: BreadcrumbProps) => {
  return (
    <nav aria-label={label} className={cn('min-w-0', className)}>
      {/* A trail wider than its row is cut at the list's end instead of widening the row: the current crumb
          truncates first, then the list clips. Only sideways, so a focused crumb's ring keeps its top and bottom. */}
      <ol className={cn('flex min-w-0 items-center overflow-x-clip', flush && '-ml-2', listClassName)}>{children}</ol>
    </nav>
  );
};

export interface CrumbProps {
  isCurrent?: boolean;
  as: React.ElementType;
  className?: string;
  to?: string;
  href?: string;
  prefetch?: boolean | null;
  children?: React.ReactNode;
  /** Prefix icon (bare SVG). The crumb wraps it in `<Icon>` and aligns it like a Button adornment. */
  icon?: React.ReactNode;
  /** Renders `CrumbSkeleton` in place of the label. */
  isLoading?: boolean;
  /**
   * Sibling control rendered next to the label (never inside it). Expected to be a
   * `size="icon-sm"` ghost control, e.g. a CopyButton. Entity switchers go in `switcher`.
   */
  action?: React.ReactNode;
  /**
   * Entity switcher rendered next to the label; spread `crumbSwitcherTriggerProps` on it.
   * When the crumb doesn't navigate (current crumb, or no `to`), its hit area covers the whole crumb.
   */
  switcher?: React.ReactNode;
  /**
   * Ends the crumb with an up-down chevron, for a crumb whose name and chevron are one button: the whole
   * crumb opens a menu (e.g. `as` a menu trigger). A separate control that opens it goes in `switcher`.
   */
  chevron?: boolean;
  /** For a crumb that navigates in place (`as="button"`) rather than through a route. */
  onClick?: React.MouseEventHandler;
  'data-testid'?: string;
}

/** A thin slash with the same space on both sides: its ink sits in the middle of its 16px box. */
const CrumbSeparatorIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="size-icon-sm text-border-strong">
    <path d="M16 3.55L7.12 20.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);

export const CrumbSkeleton = (props: { 'data-testid'?: string }) => <Skeleton className="h-3 w-24" {...props} />;

export const Crumb = ({
  className,
  as,
  to,
  href,
  isCurrent,
  action,
  switcher,
  chevron,
  icon,
  isLoading,
  children,
  ...props
}: CrumbProps) => {
  const Root = as || 'span';
  const switcherCoversCrumb = Boolean(switcher && (isCurrent || (!to && !href)));
  const crumbRef = React.useRef<HTMLLIElement>(null);

  return (
    <>
      <li
        ref={crumbRef}
        className={cn(
          // Crumbs are 24px tall with an 8px radius: a trail is too tight for pills, and no radius token sits at 8px.
          // The name, the switcher and the whole-crumb hover all read it, so they hover as one shape.
          'group flex h-6 min-w-0 items-center [--crumb-radius:8px]',
          isCurrent ? 'shrink' : 'shrink-0',
          // The name and the chevron read as one button, with the same space at both ends: like
          // `chevron`, the switcher's chevron draws inside its box, so the crumb ends with only 1px after it.
          switcherCoversCrumb &&
            'relative rounded-(--crumb-radius) pr-px has-[[data-slot=crumb-switcher]_[data-popup-open]]:bg-fill-subtle has-[[data-slot=crumb-switcher]_button:enabled]:hover:bg-fill-subtle has-[[data-slot=crumb-switcher]_button:enabled]:active:bg-fill',
        )}
      >
        <Root
          aria-current={isCurrent ? 'page' : undefined}
          className={cn(
            'inline-flex h-6 min-w-0 items-center gap-2 overflow-hidden rounded-(--crumb-radius) px-2 text-label',
            // The chevron draws ~5px inside its box, so the crumb ends with less padding after it: its ink then
            // ends as far from the edge as the name starts from the other one.
            chevron && 'pr-0.5',
            controlStateColorTransition,
            // Long labels truncate: the current crumb gets more room than nav crumbs.
            isCurrent
              ? 'max-w-xs cursor-default text-foreground'
              : switcherCoversCrumb
                ? cn(quietTextHoverInGroup, 'max-w-48')
                : cn(quietTextHover, 'max-w-48 cursor-pointer hover:bg-fill-subtle active:bg-fill'),
            className,
          )}
          to={to}
          href={href}
          {...props}
        >
          {icon && (
            <Icon
              className={cn(
                'ml-[-.3em] shrink-0 opacity-50 group-hover:opacity-100',
                'transition-opacity duration-normal ease-out-custom',
              )}
            >
              {icon}
            </Icon>
          )}
          {isLoading ? (
            <CrumbSkeleton />
          ) : (
            // `text-overflow` needs a block container, so the label truncates in its
            // own box rather than on the flex Root. Works for plain strings and for
            // components that resolve to a string (route-header `Component` crumbs).
            <span className="min-w-0 flex-1 truncate">{children}</span>
          )}
          {chevron && (
            <Icon size="sm" className="-ml-1 shrink-0 text-muted-foreground">
              <IconChevronGrabberVertical aria-hidden="true" />
            </Icon>
          )}
        </Root>
        {switcher && (
          <span
            data-slot="crumb-switcher"
            className={cn(
              // Overlaps the name by 4px, so the two hovers touch.
              '-ml-1 flex h-6 shrink-0 items-center',
              switcherCoversCrumb
                ? '[&_button]:bg-transparent! [&_button:enabled]:after:absolute [&_button:enabled]:after:inset-0 [&_button:enabled]:after:rounded-(--crumb-radius)'
                : // A switcher of its own is 20px wide: its hit area reaches 4px past each side, so it's 28px wide.
                  'relative [&_button]:before:absolute [&_button]:before:-inset-x-1 [&_button]:before:inset-y-0',
            )}
          >
            {/* The switcher's popup opens from the crumb's start, like a menu on the whole crumb. */}
            <PopupAnchorProvider value={crumbRef}>{switcher}</PopupAnchorProvider>
          </span>
        )}
        {action && <span className="-ml-1 flex h-control-sm shrink-0 items-center">{action}</span>}
      </li>
      {!isCurrent && (
        <li role="separator" className="flex h-full shrink-0 items-center">
          <CrumbSeparatorIcon />
        </li>
      )}
    </>
  );
};
