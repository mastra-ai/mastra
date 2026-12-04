import type { SidebarLink, SidebarSection } from '@mastra/playground-ui/components/Sidebar';
import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';
import { useMemo } from 'react';

import { getIsLinkActive } from './get-is-link-active';
import { bottomNav, mainNav } from './nav-items';
import type { NavItem } from './nav-items';
import { getPermissionForRoute, hasRoutePermission } from '@/domains/auth/route-permissions';

export const AGENT_BUILDER_URL = '/agent-builder';

/**
 * What decides which nav items show. Each field is `undefined` while the data behind it loads: the boot shell knows
 * none of them, `AppSidebar` learns them one by one.
 */
export interface StudioNavState {
  isMastraPlatform: boolean;
  /** The user's permissions; undefined while they load. */
  permissions?: {
    hasPermission: (permission: string) => boolean;
    hasAnyPermission: (permissions: string[]) => boolean;
  };
  isCmsAvailable?: boolean;
  isConnectSurfaceMounted?: boolean;
  isAgentBuilderVisible?: boolean;
  /** MCP Servers and Workspaces sit in the nav, rather than under More, only when the server has some. */
  hasMcpServers?: boolean;
  hasWorkspaces?: boolean;
}

export type StudioNavLink = SidebarLink & { isActive: boolean };

const CMS_ONLY_URLS = new Set(['/prompts']);
const isBoolean = (stored: unknown): stored is boolean => typeof stored === 'boolean';
const isUrlList = (stored: unknown): stored is string[] =>
  Array.isArray(stored) && stored.every(url => typeof url === 'string');

export const studioNavMemoryKeys = {
  /** The nav URLs this server showed the user last time, once everything deciding them had loaded. */
  nav: (baseUrl: string) => `mastra:studio:${baseUrl}:nav`,
  hasMcpServers: (baseUrl: string) => `mastra:studio:${baseUrl}:has-mcp-servers`,
  hasWorkspaces: (baseUrl: string) => `mastra:studio:${baseUrl}:has-workspaces`,
};

/** Whether an item shows: true or false once what it depends on is known, undefined while that loads. */
export function getNavItemVisibility(item: NavItem, state: StudioNavState): boolean | undefined {
  if (item.hidden) return false;
  if (state.isMastraPlatform && !item.isOnMastraPlatform) return false;

  const checks: (boolean | undefined)[] = [];
  if (item.url === '/connections') checks.push(state.isConnectSurfaceMounted);
  if (CMS_ONLY_URLS.has(item.url)) checks.push(state.isCmsAvailable);
  const permission = getPermissionForRoute(item.url);
  if (permission && permission !== 'public') {
    checks.push(
      state.permissions &&
        hasRoutePermission(permission, state.permissions.hasPermission, state.permissions.hasAnyPermission),
    );
  }

  if (checks.includes(false)) return false;
  return checks.includes(undefined) ? undefined : true;
}

function toSidebarLink(item: NavItem): SidebarLink {
  const { Icon } = item;
  return { name: item.name, url: item.url, icon: <Icon /> };
}

const allItems = [...mainNav.flatMap(section => section.items), ...bottomNav];

/**
 * Studio's nav, for both the boot shell and `AppSidebar`. Nav items aren't data, so they render for real from the
 * first frame. Which of them show depends on data (permissions, CMS, the connect surface): while that loads, an item
 * shows as it did last time on this server (`useLastKnown`), so a reload looks settled and nothing the user lacks
 * flashes. Never seen yet, an item that needs no permission renders for real and a gated one holds its place with a
 * skeleton row (`isPending`).
 */
export function useStudioNav({
  baseUrl,
  pathname,
  state,
}: {
  baseUrl: string;
  pathname: string;
  state: StudioNavState;
}) {
  const hasMcpServers = useLastKnown(studioNavMemoryKeys.hasMcpServers(baseUrl), state.hasMcpServers, isBoolean);
  const hasWorkspaces = useLastKnown(studioNavMemoryKeys.hasWorkspaces(baseUrl), state.hasWorkspaces, isBoolean);

  const visibility = new Map(allItems.map(item => [item.url, getNavItemVisibility(item, state)]));
  visibility.set(AGENT_BUILDER_URL, state.isAgentBuilderVisible);
  const settled = [...visibility.values()].every(visible => visible !== undefined);
  // A string, so the stored list only changes when the visible set does.
  const visibleUrls = settled
    ? [...visibility]
        .filter(([, visible]) => visible)
        .map(([url]) => url)
        .join('\n')
    : undefined;
  const loaded = useMemo(
    () => (visibleUrls === undefined ? undefined : visibleUrls.split('\n').filter(Boolean)),
    [visibleUrls],
  );
  const lastKnown = useLastKnown(studioNavMemoryKeys.nav(baseUrl), loaded, isUrlList);

  /** true or false once known or remembered; undefined while it was never seen (a skeleton row). */
  const shows = (url: string) => visibility.get(url) ?? (lastKnown ? lastKnown.includes(url) : undefined);

  const hasDataByUrl: Record<string, boolean | undefined> = { '/mcps': hasMcpServers, '/workspaces': hasWorkspaces };
  const sections: SidebarSection[] = mainNav.map(section => {
    const shown = section.items.filter(item => shows(item.url) !== false);
    const linkForItem = (item: NavItem) => ({
      ...toSidebarLink(item),
      isActive: getIsLinkActive(item, pathname, shown),
      isPending: shows(item.url) === undefined,
    });
    return {
      key: section.key,
      title: section.title,
      href: section.href,
      isHeaderActive: !!(
        section.href &&
        pathname === section.href &&
        !shown.some(item => getIsLinkActive(item, pathname, shown))
      ),
      links: shown.filter(item => !item.foldable).map(linkForItem),
      moreLinks: shown
        .filter(item => item.foldable)
        // Folded under More by default, a pending item moves nothing; only those that sit in the nav hold a place.
        .filter(item => shows(item.url) !== undefined || item.url in hasDataByUrl)
        .map(item => {
          const link = linkForItem(item);
          if (!(item.url in hasDataByUrl)) return { ...link, defaultVisible: false };
          const hasData = hasDataByUrl[item.url];
          return { ...link, defaultVisible: hasData ?? true, isPending: link.isPending || hasData === undefined };
        }),
    };
  });

  const bottomLinks: StudioNavLink[] = bottomNav
    .filter(item => shows(item.url) !== false)
    .map(item => ({
      ...toSidebarLink(item),
      isActive: getIsLinkActive(item, pathname),
      isPending: shows(item.url) === undefined,
    }));

  return { sections, bottomLinks, showsAgentBuilder: shows(AGENT_BUILDER_URL) === true };
}
