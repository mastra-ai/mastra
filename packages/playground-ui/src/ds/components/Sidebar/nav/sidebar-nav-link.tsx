import React from 'react';
import type { ComponentProps } from 'react';
import { useLinkOpensView } from '../nav-stack/use-link-opens-view';
import type { SidebarState } from '../root/sidebar-context';
import { useMaybeSidebarState } from '../root/sidebar-context';
import { navItemClasses, navItemLayoutClasses, navRowSurfaceClasses } from './sidebar-nav-item-classes';
import type { SidebarNavItemSize } from './sidebar-nav-item-classes';
import { SidebarNavLabel } from './sidebar-nav-label';
import { Button } from '@/ds/components/Button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { IconChevronRightMedium } from '@/ds/icons/central/IconChevronRightMedium';
import type { LinkComponent } from '@/ds/types/link-component';
import { cn } from '@/lib/utils';

export type SidebarLink = {
  name: string;
  url: string;
  icon?: React.ReactNode;
  children?: SidebarLink[];
  isActive?: boolean;
  variant?: 'default' | 'featured';
  tooltipMsg?: string;
  /** Shows the caret for a link that opens another sidebar view. Unset, it follows the nav stack's `viewForUrl`. */
  opensView?: boolean;
  /** @deprecated Prefer nested `children`; accepted for callers still rendering manual sublinks. */
  indent?: boolean;
};

export type SidebarNavLinkProps = Omit<ComponentProps<'li'>, 'children'> & {
  link?: SidebarLink;
  isActive?: boolean;
  state?: SidebarState;
  children?: React.ReactNode;
  size?: SidebarNavItemSize;
  render?: React.ReactElement<SlottedNavChildProps>;
  action?: React.ReactNode;
  LinkComponent?: LinkComponent;
  level?: number;
  subItems?: React.ReactNode;
  /**
   * When true, render `children` as the interactive element.
   * Use for `<button>` items or custom router Links. Item classes are forwarded
   * to the slotted element. `link.url` and `LinkComponent` are ignored; other
   * `link` presentation fields still apply when supplied.
   *
   * @deprecated Prefer typed render composition for new APIs; this legacy
   * slotted prop will be migrated separately.
   */
  asChild?: boolean;
};

type SlottedNavChildProps = {
  className?: string;
  children?: React.ReactNode;
  'aria-current'?: 'page';
};

export function SidebarNavLink({
  link,
  state: stateProp,
  children,
  isActive,
  size,
  render,
  action,
  className,
  LinkComponent: LinkProp,
  level: levelProp,
  subItems,
  asChild = false,
  ...props
}: SidebarNavLinkProps) {
  if (render && asChild) {
    throw new Error('SidebarNavLink accepts either `render` or `asChild`, not both.');
  }

  const ctx = useMaybeSidebarState();
  const state: SidebarState = stateProp ?? ctx?.state ?? 'default';
  const Link: LinkComponent = LinkProp ?? ctx?.LinkComponent ?? 'a';
  const isCollapsed = state === 'collapsed';
  const isFeatured = link?.variant === 'featured';
  const level = levelProp ?? (link?.indent ? 1 : 0);
  const rowAction = isCollapsed ? undefined : action;
  const leadsIntoView = useLinkOpensView(link?.url);
  const opensView = link?.opensView ?? leadsIntoView;

  const itemClassName = rowAction
    ? cn(navItemLayoutClasses({ level, size }), 'flex-1 pr-1')
    : cn(navItemClasses({ isActive, isCollapsed, isFeatured, level, size }), opensView && !isCollapsed && 'pr-2');

  return (
    <li {...props} className={cn('relative flex min-w-0 flex-col', className)}>
      <NavRowBody action={rowAction} surfaceClassName={navRowSurfaceClasses({ isActive, isFeatured })}>
        <NavRowTooltip label={navTooltipLabel(link, isCollapsed)}>
          {navInteractiveRow({
            render,
            asChild,
            children,
            link,
            state,
            Link,
            isActive,
            opensView,
            className: itemClassName,
          })}
        </NavRowTooltip>
      </NavRowBody>
      {!isCollapsed && subItems}
    </li>
  );
}

function navInteractiveRow({
  render,
  asChild,
  children,
  link,
  state,
  Link,
  isActive,
  opensView,
  className,
}: {
  render?: React.ReactElement<SlottedNavChildProps>;
  asChild: boolean;
  children?: React.ReactNode;
  link?: SidebarLink;
  state: SidebarState;
  Link: LinkComponent;
  isActive?: boolean;
  opensView: boolean;
  className: string;
}) {
  // The current row is announced, not merely tinted: its fill is the only thing that says
  // "you are here", and a fill says nothing to a screen reader.
  const current = isActive ? ('page' as const) : undefined;
  const caret =
    opensView && state !== 'collapsed' ? (
      <IconChevronRightMedium aria-hidden="true" className="!size-icon-sm opacity-55" />
    ) : null;

  if (render || asChild) {
    const slotted = render ?? children;
    if (!React.isValidElement<SlottedNavChildProps>(slotted)) {
      throw new Error(
        'SidebarNavLink requires a valid React element child when `asChild` is true so it can apply `SlottedNavChildProps` and merge `itemClassName`.',
      );
    }

    return React.cloneElement(slotted, {
      className: cn(className, slotted.props.className),
      'aria-current': current,
      children: (
        <>
          {slotted.props.children}
          {caret}
        </>
      ),
    });
  }

  if (!link) return children;

  const externalParams = /^(https?:)?\/\//.test(link.url) ? { target: '_blank', rel: 'noreferrer' } : {};

  return (
    <Link href={link.url} {...externalParams} aria-current={current} className={className}>
      {link.icon}
      <SidebarNavLabel state={state}>{link.name}</SidebarNavLabel>
      {children}
      {caret}
    </Link>
  );
}

function navTooltipLabel(link: SidebarLink | undefined, isCollapsed: boolean) {
  if (!link) return undefined;
  if (link.tooltipMsg) return isCollapsed ? `${link.name}: ${link.tooltipMsg}` : link.tooltipMsg;
  return isCollapsed ? link.name : undefined;
}

function NavRowTooltip({ label, children }: { label?: string; children: React.ReactNode }) {
  if (!React.isValidElement(children)) return children;

  return (
    <Tooltip disabled={!label}>
      <TooltipTrigger render={children} />
      {label ? (
        <TooltipContent side="right" align="center" sideOffset={16}>
          {label}
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
}

function NavRowBody({
  action,
  surfaceClassName,
  children,
}: {
  action?: React.ReactNode;
  surfaceClassName: string;
  children: React.ReactNode;
}) {
  if (!action) return children;

  return (
    <div
      className={cn(
        // `--nav-action-inset`: what a 30px row leaves on each side of the 24px `Sidebar.NavAction` (3px).
        '[--nav-action-inset:calc((var(--spacing-control-md)-var(--spacing)*6)/2)]',
        'group/nav-row relative flex min-w-0 items-center pr-(--nav-action-inset) has-[[data-slot=sidebar-nav-description]]:items-start',
        surfaceClassName,
      )}
    >
      {children}
      {/* A row with a description tucks its actions into the top-right corner, as far from
          the top as `Sidebar.NavAction` sits from the right. */}
      <span className="flex shrink-0 items-center group-has-[[data-slot=sidebar-nav-description]]/nav-row:pt-(--nav-action-inset)">
        {action}
      </span>
    </div>
  );
}

/**
 * An icon button for a row's `action` slot: 24px, so it keeps 3px from the row's top and
 * right edges on a 30px row, with corners inset from the row's `rounded-lg` by those 3px.
 *
 * A row with actions is `group/nav-row` and `relative`, so `revealOnHover` actions show while their own row is
 * hovered or focused, without lighting up while a nested row in `subItems` is hovered.
 */
export function SidebarNavAction({
  className,
  revealOnHover = false,
  ...props
}: Omit<ComponentProps<typeof Button>, 'variant' | 'size'> & {
  /**
   * With a mouse, shows the action only while its row is hovered or focused, or while the menu it opens is open.
   * Always shown on touch, which has no hover. Takes no room while hidden.
   */
  revealOnHover?: boolean;
}) {
  return (
    <Button
      type="button"
      {...props}
      variant="ghost"
      size="icon-sm"
      className={cn(
        'size-6 rounded-[calc(var(--radius-lg)-3px)]',
        revealOnHover &&
          'group-focus-within/nav-row:flex group-hover/nav-row:flex data-[popup-open]:flex pointer-fine:hidden',
        className,
      )}
    />
  );
}
