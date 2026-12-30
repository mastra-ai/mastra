import { useId, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import { relativeTime } from '../board/relative-time';
import { sessionBeltLabel } from '../session-belt-label';
import { SessionActionsMenu } from './session-actions-menu';
import { SessionMenuItems } from './session-menu-items';
import type { SessionMenuActions } from './session-menu-items';
import { ActivityBelt } from '@/ds/components/Activity';
import type { ActivityStatus } from '@/ds/components/Activity';
import { ContextMenu } from '@/ds/components/ContextMenu';
import { HoverCard, HoverCardTrigger } from '@/ds/components/HoverCard';
import { RenamePopover } from '@/ds/components/RenamePopover';
import type { RenamePopoverProps } from '@/ds/components/RenamePopover';
import { Sidebar, useMaybeSidebar } from '@/ds/components/Sidebar';
import { Spinner } from '@/ds/components/Spinner';
import { IconPin } from '@/ds/icons/central/IconPin';
import type { LinkComponent } from '@/ds/types/link-component';
import { cn } from '@/lib/utils';

/**
 * One session in a sidebar list, built on `Sidebar.NavLink` so every session list renders with the
 * same density, hover and active states. Lifecycle shows as an activity belt; the trailing slot
 * beside the label holds the spinner, a host badge and the actions menu, which swap in place and
 * collapse the slot when there is nothing to show. Because that slot comes and goes, the belt, the
 * menu and the preview card anchor to the row box instead.
 */
export function SessionNavRow({
  name,
  label,
  accessibleName,
  url,
  title,
  level,
  active,
  disabled = false,
  loading = false,
  status,
  pinned,
  onPinChange,
  updatedAt,
  compact = false,
  leading,
  metaLine,
  describedBy,
  linkExtras,
  actions,
  badge,
  menu,
  rename,
  preview,
  LinkComponent,
  subItems,
}: {
  name: string;
  /** Shown instead of the name; the name stays in the accessible name unless `accessibleName` is set. */
  label?: ReactNode;
  accessibleName?: string;
  url: string;
  /** Hover tooltip when there is no preview card. */
  title?: string;
  /** Indent level for nested rows. */
  level?: number;
  active: boolean;
  disabled?: boolean;
  /** True while an async open is in flight: shows a spinner and blocks clicks. */
  loading?: boolean;
  status?: ActivityStatus;
  pinned: boolean;
  onPinChange: (pinned: boolean) => void;
  updatedAt: string;
  /** Single-line row; otherwise a second line shows when it was updated. */
  compact?: boolean;
  /** Leading icon, such as the owner's avatar or the work item's source. */
  leading?: ReactNode;
  /** Shown on the second line after the updated time. */
  metaLine?: ReactNode;
  /** Ids of host elements that describe the link. */
  describedBy?: string;
  /** Rendered at the end of the link, such as a hidden status description. */
  linkExtras?: ReactNode;
  /** Shown between the belt and the trailing slot, such as a sharing popover. */
  actions?: ReactNode;
  /** Holds the trailing slot until the row is hovered, such as a merged badge. */
  badge?: ReactNode;
  menu?: SessionMenuActions;
  /**
   * Adds "Rename" to the row's menus, which renames the session in a popover on the row. Omit when the viewer may not
   * rename this session. A host that renames it elsewhere sets `menu.onRename` instead.
   */
  rename?: Pick<RenamePopoverProps, 'onRename' | 'maxLength' | 'clip'>;
  /** Hover card content, anchored to the row box. Skipped on touch. */
  preview?: (anchor: RefObject<HTMLSpanElement | null>) => ReactNode;
  /** Overrides the sidebar's link, e.g. to carry router state. */
  LinkComponent?: LinkComponent;
  /** Rows nested under this one. */
  subItems?: ReactNode;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const timeId = useId();
  const [renaming, setRenaming] = useState(false);
  const sidebar = useMaybeSidebar();
  const Link = LinkComponent ?? sidebar?.LinkComponent ?? 'a';
  // Touch has no hover: the card would only open behind the tap that already navigated away.
  const previewCard = sidebar?.isMobile ? undefined : preview;
  const blocked = disabled || loading;
  const ago = relativeTime(updatedAt);

  const link = (
    <Link
      href={url}
      aria-current={active ? 'page' : undefined}
      aria-label={accessibleName ?? (typeof label === 'string' ? `${label}: ${name}` : name)}
      aria-describedby={[describedBy, compact ? undefined : timeId].filter(Boolean).join(' ') || undefined}
      aria-disabled={blocked || undefined}
      tabIndex={blocked ? -1 : undefined}
      onClick={event => {
        if (blocked) {
          event.preventDefault();
          return;
        }
        // Selecting a session navigates away, so the mobile nav drawer must close.
        if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
          sidebar?.setOpenMobile(false);
        }
      }}
      onAuxClick={event => {
        if (blocked) event.preventDefault();
      }}
      title={previewCard ? undefined : title}
    >
      {leading}
      <Sidebar.NavLabel
        description={
          compact ? undefined : (
            <>
              <time id={timeId} dateTime={updatedAt} title={`Updated ${ago}`} className="tabular-nums">
                <span className="sr-only">Updated </span>
                {ago}
              </time>
              {metaLine}
            </>
          )
        }
      >
        {label ?? name}
      </Sidebar.NavLabel>
      {pinned && !loading ? (
        <IconPin aria-label={`${name} pinned`} tone="faint" className="size-icon-xs shrink-0" />
      ) : null}
      {linkExtras}
    </Link>
  );

  const menuItems = (kind: 'context' | 'dropdown') => (
    <SessionMenuItems
      menu={kind}
      url={url}
      pinned={pinned}
      onPinChange={onPinChange}
      {...menu}
      onRename={rename ? () => setRenaming(true) : menu?.onRename}
    />
  );
  const belt = loading ? undefined : status;
  const trailingShown = loading || badge !== undefined;
  const action = (
    <>
      <span ref={anchor} aria-hidden className="pointer-events-none absolute inset-0" />
      {belt ? <ActivityBelt status={belt} label={sessionBeltLabel(belt, name)} /> : null}
      {actions}
      <span className={cn(trailingSlot, trailingShown ? 'grid' : revealedSlot)}>
        {loading ? (
          <Spinner size="sm" aria-label={`Opening ${name}`} tone="muted" />
        ) : (
          <>
            {badge === undefined ? null : <span className={cn('flex', yieldsToActions)}>{badge}</span>}
            <SessionActionsMenu name={name} anchor={anchor} disabled={disabled}>
              {menuItems('dropdown')}
            </SessionActionsMenu>
          </>
        )}
      </span>
    </>
  );

  const row = (
    <ContextMenu
      onOpenChange={(open, details) => {
        if (open && blocked) details.cancel();
      }}
    >
      <ContextMenu.Trigger
        render={
          <Sidebar.NavLink
            link={{ name, url }}
            isActive={active}
            level={level}
            // 0ms both ways: each row owns its card, so a close delay leaves the previous one up while the next opens
            render={previewCard ? <HoverCardTrigger delay={0} closeDelay={0} render={link} /> : link}
            action={action}
            subItems={subItems}
          />
        }
      />
      {blocked ? null : <ContextMenu.Content>{menuItems('context')}</ContextMenu.Content>}
    </ContextMenu>
  );

  // Beside the row, not in it: a right click or a press in the popover is not one on the row.
  const renamePopover = rename ? (
    <RenamePopover
      {...rename}
      name={name}
      label="Session title"
      anchor={anchor}
      open={renaming}
      onOpenChange={setRenaming}
    />
  ) : null;

  if (!previewCard) {
    return (
      <>
        {row}
        {renamePopover}
      </>
    );
  }

  return (
    <>
      <HoverCard
        onOpenChange={(open, details) => {
          // The card would open over the popover, both anchored to the row.
          if (open && renaming) details.cancel();
        }}
      >
        {row}
        {previewCard(anchor)}
      </HoverCard>
      {renamePopover}
    </>
  );
}

// As wide as `Sidebar.NavAction`, so swapping the badge for the menu never moves the label.
const trailingSlot = 'size-6 shrink-0 grid-rows-1 place-items-center *:col-start-1 *:row-start-1';

// An empty slot claims no width, so the label runs the full row until there is something to show.
const revealedSlot =
  'grid pointer-fine:hidden group-focus-within/nav-row:grid group-hover/nav-row:grid group-has-[[data-popup-open]]/nav-row:grid';

// The actions menu owns the slot as soon as the row is hovered, focused, or its menu is open.
const yieldsToActions =
  'pointer-coarse:hidden group-hover/nav-row:hidden group-focus-within/nav-row:hidden group-has-[[data-popup-open]]/nav-row:hidden';
