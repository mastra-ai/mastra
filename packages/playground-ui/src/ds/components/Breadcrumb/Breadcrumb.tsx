import React from 'react';

import { Icon } from '../../icons/Icon';
import { SlashIcon } from '../../icons/SlashIcon';
import { Skeleton } from '@/ds/components/Skeleton';
import { controlSizeClasses } from '@/ds/primitives/control-size';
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
   * A crumb is a pill with its own padding, so its label otherwise starts 0.9em in from the edge; `flush`
   * pulls the list back by that padding and lets the hover pill reach into the gutter.
   */
  flush?: boolean;
}

export const Breadcrumb = ({ children, label, className, listClassName, flush = false }: BreadcrumbProps) => {
  return (
    <nav aria-label={label} className={cn('min-w-0', className)}>
      {/* `text-label` is the crumbs' own role, so `.9em` here is their padding to the pixel.
          A trail wider than its row is cut at the list's end instead of widening the row: the current crumb
          truncates first, then the list clips. Only sideways, so a focused crumb's ring keeps its top and bottom. */}
      <ol
        className={cn(
          'flex min-w-0 items-center gap-0.5 overflow-x-clip',
          flush && 'ml-[-.9em] text-label',
          listClassName,
        )}
      >
        {children}
      </ol>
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
  /** For a crumb that navigates in place (`as="button"`) rather than through a route. */
  onClick?: React.MouseEventHandler;
  'data-testid'?: string;
}

export const CrumbSkeleton = (props: { 'data-testid'?: string }) => <Skeleton className="h-3 w-24" {...props} />;

export const Crumb = ({
  className,
  as,
  to,
  href,
  isCurrent,
  action,
  switcher,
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
          'group flex h-control-sm min-w-0 items-center',
          isCurrent ? 'shrink' : 'shrink-0',
          switcherCoversCrumb &&
            'relative rounded-full has-[[data-slot=crumb-switcher]_[data-popup-open]]:bg-fill-subtle has-[[data-slot=crumb-switcher]_button:enabled]:hover:bg-fill-subtle has-[[data-slot=crumb-switcher]_button:enabled]:active:bg-fill',
        )}
      >
        <Root
          aria-current={isCurrent ? 'page' : undefined}
          className={cn(
            // Same box as `buttonVariants({ variant: 'ghost', size: 'sm' })` so a label and an
            // icon-sm control sitting next to it share height, radius, padding and colors.
            'inline-flex min-w-0 items-center gap-2 overflow-hidden rounded-full px-[.9em]',
            controlSizeClasses.sm,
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
        </Root>
        {switcher && (
          <span
            data-slot="crumb-switcher"
            className={cn(
              '-ml-1 flex h-control-sm shrink-0 items-center',
              switcherCoversCrumb &&
                '[&_button]:bg-transparent! [&_button:enabled]:after:absolute [&_button:enabled]:after:inset-0 [&_button:enabled]:after:rounded-full',
            )}
          >
            {/* The switcher's popup opens from the crumb's start, like a menu on the whole crumb. */}
            <PopupAnchorProvider value={crumbRef}>{switcher}</PopupAnchorProvider>
          </span>
        )}
        {action && <span className="-ml-1 flex h-control-sm shrink-0 items-center">{action}</span>}
      </li>
      {!isCurrent && (
        <li role="separator" className="flex h-full items-center">
          <Icon className="text-subtle-foreground">
            <SlashIcon />
          </Icon>
        </li>
      )}
    </>
  );
};
