import { LogoWithoutText } from '@mastra/playground-ui/components/Logo';
import { Sidebar, useSidebar } from '@mastra/playground-ui/components/Sidebar';
import type { SidebarLink } from '@mastra/playground-ui/components/Sidebar';
import { useConnectSurface } from '@mastra/playground-ui/domains/connect';
import { useKeyboardShortcutLabel } from '@mastra/playground-ui/hooks/use-keyboard-shortcut-label';
import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';
import { IconMaintenance } from '@mastra/playground-ui/icons/central/IconMaintenance';
import { useAuthCapabilities, isAuthenticated } from '@mastra/react/hooks/auth';
import { useMCPServers } from '@mastra/react/hooks/mcps';
import { useWorkspaces } from '@mastra/react/hooks/workspace';
import { useLocation } from 'react-router';
import { useAgentBuilderSidebarVisibility } from '@/domains/agent-builder/hooks/use-agent-builder-sidebar-visibility';
import { AuthStatus } from '@/domains/auth/components/auth-status';
import { ImpersonationBanner } from '@/domains/auth/components/impersonation-banner';
import { usePermissions } from '@/domains/auth/hooks/use-permissions';
import { getPermissionForRoute, hasRoutePermission } from '@/domains/auth/route-permissions';
import { useIsCmsAvailable } from '@/domains/cms/hooks/use-is-cms-available';
import { MastraVersionNavLink } from '@/domains/configuration/components/mastra-version-nav-link';
import { useStudioConfig } from '@/domains/configuration/context/studio-config-state';
import { useNavigationCommand } from '@/lib/command';
import { useMastraPlatform } from '@/lib/mastra-platform/hooks/use-mastra-platform';
import { getIsLinkActive } from '@/lib/nav/get-is-link-active';
import { bottomNav, mainNav } from '@/lib/nav/nav-items';
import type { NavItem } from '@/lib/nav/nav-items';

declare global {
  interface Window {
    MASTRA_HIDE_CLOUD_CTA: string;
    MASTRA_TEMPLATES?: string;
  }
}

const isBoolean = (stored: unknown): stored is boolean => typeof stored === 'boolean';

function toSidebarLink(item: NavItem): SidebarLink {
  const { Icon } = item;
  return { name: item.name, url: item.url, icon: <Icon /> };
}

export function AppSidebar() {
  const { state, isMobile, setOpenMobile } = useSidebar();
  const { setOpen: setNavigationCommandOpen } = useNavigationCommand({ enableShortcut: false });
  const commandShortcutLabel = useKeyboardShortcutLabel('K');

  const location = useLocation();
  const pathname = location.pathname;

  const { isMastraPlatform } = useMastraPlatform();
  const { data: authCapabilities } = useAuthCapabilities();
  const { isCmsAvailable, isLoading: isCmsLoading } = useIsCmsAvailable();
  const { hasPermission, hasAnyPermission, isLoading: isPermissionsLoading } = usePermissions();
  // The Connections entry only shows once the connect-surface probe confirms
  // userConnectRoutes() is mounted (a 401 still means mounted). The page stays
  // reachable at /connections, where the empty states explain the setup.
  const { data: connectSurface } = useConnectSurface();
  const isConnectSurfaceMounted = connectSurface !== undefined && connectSurface.status !== 'not-mounted';

  const isUserAuthenticated = authCapabilities && isAuthenticated(authCapabilities);
  const cmsOnlyLinks = new Set(['/prompts']);
  const { isVisible: isAgentBuilderVisible } = useAgentBuilderSidebarVisibility();
  const isAgentBuilderActive = pathname === '/agent-builder' || pathname.startsWith('/agent-builder/');

  const openNavigationCommand = () => {
    if (isMobile) setOpenMobile(false);
    setNavigationCommandOpen(true);
  };

  const filterItem = (item: NavItem) => {
    if (item.hidden) return false;
    if (item.url === '/connections' && !isConnectSurfaceMounted) return false;
    if (cmsOnlyLinks.has(item.url) && !isCmsAvailable && !isCmsLoading) return false;
    if (isMastraPlatform && !item.isOnMastraPlatform) return false;
    if (isPermissionsLoading) {
      const pending = getPermissionForRoute(item.url);
      if (pending && pending !== 'public') return false;
    }
    const requiredPermission = getPermissionForRoute(item.url);
    if (!hasRoutePermission(requiredPermission, hasPermission, hasAnyPermission)) {
      return false;
    }
    return true;
  };

  // MCP Servers and Workspaces show inline only when the server has some. On reload they take the last known answer
  // for this server at once, so the nav doesn't move; never seen yet, a skeleton row holds their place.
  const { baseUrl } = useStudioConfig();
  const { data: mcpServers } = useMCPServers();
  const { data: workspaces } = useWorkspaces();
  const hasMcpServers = useLastKnown(
    `mastra:studio:${baseUrl}:has-mcp-servers`,
    mcpServers ? mcpServers.length > 0 : undefined,
    isBoolean,
  );
  const hasWorkspaces = useLastKnown(
    `mastra:studio:${baseUrl}:has-workspaces`,
    workspaces ? workspaces.workspaces.length > 0 : undefined,
    isBoolean,
  );
  const hasDataByUrl: Record<string, boolean | undefined> = { '/mcps': hasMcpServers, '/workspaces': hasWorkspaces };
  const filteredBottom = bottomNav.filter(filterItem);
  const sections = mainNav.map(section => {
    const items = section.items.filter(filterItem);
    const linkForItem = (item: NavItem) => ({
      ...toSidebarLink(item),
      isActive: getIsLinkActive(item, pathname, items),
    });
    return {
      key: section.key,
      title: section.title,
      href: section.href,
      isHeaderActive: !!(
        section.href &&
        pathname === section.href &&
        !items.some(item => getIsLinkActive(item, pathname, items))
      ),
      links: items.filter(item => !item.foldable).map(linkForItem),
      moreLinks: items
        .filter(item => item.foldable)
        .map(item => {
          const hasData = hasDataByUrl[item.url];
          return {
            ...linkForItem(item),
            defaultVisible: hasData ?? item.url in hasDataByUrl,
            isPending: item.url in hasDataByUrl && hasData === undefined,
          };
        }),
    };
  });

  return (
    <Sidebar aria-label="Sidebar">
      <Sidebar.Header
        collapsedLogo={<LogoWithoutText className="size-6" />}
        actions={isUserAuthenticated && <AuthStatus />}
      >
        <Sidebar.Brand logo={<LogoWithoutText className="size-6" />} title="Mastra Studio" />
        {!isMobile && (
          <Sidebar.SearchTrigger
            aria-label="Search and navigate"
            shortcut={commandShortcutLabel}
            onClick={openNavigationCommand}
          />
        )}
        <Sidebar.Trigger />
      </Sidebar.Header>

      {isAgentBuilderVisible && (
        <Sidebar.NavList className="mb-1">
          <Sidebar.NavLink
            state={state}
            link={{
              name: 'Agent Builder',
              url: '/agent-builder',
              icon: <IconMaintenance />,
            }}
            isActive={isAgentBuilderActive}
          />
        </Sidebar.NavList>
      )}

      <ImpersonationBanner />

      <Sidebar.Nav>
        <Sidebar.Sections sections={sections} visibilityStorageKey="mastra:studio:sidebar-visibility" customizable />
      </Sidebar.Nav>

      <Sidebar.Footer>
        <Sidebar.NavList>
          {filteredBottom.map(item => (
            <Sidebar.NavLink
              key={item.name}
              state={state}
              link={toSidebarLink(item)}
              isActive={getIsLinkActive(item, pathname)}
            />
          ))}
          <MastraVersionNavLink state={state} />
        </Sidebar.NavList>
      </Sidebar.Footer>
    </Sidebar>
  );
}
