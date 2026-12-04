import { LogoWithoutText } from '@mastra/playground-ui/components/Logo';
import { Sidebar, useSidebar } from '@mastra/playground-ui/components/Sidebar';
import { useConnectSurface } from '@mastra/playground-ui/domains/connect';
import { useKeyboardShortcutLabel } from '@mastra/playground-ui/hooks/use-keyboard-shortcut-label';
import { IconMaintenance } from '@mastra/playground-ui/icons/central/IconMaintenance';
import { useAuthCapabilities, isAuthenticated } from '@mastra/react/hooks/auth';
import { useMCPServers } from '@mastra/react/hooks/mcps';
import { useWorkspaces } from '@mastra/react/hooks/workspace';
import { useLocation } from 'react-router';
import { useAgentBuilderSidebarVisibility } from '@/domains/agent-builder/hooks/use-agent-builder-sidebar-visibility';
import { AuthStatus } from '@/domains/auth/components/auth-status';
import { ImpersonationBanner } from '@/domains/auth/components/impersonation-banner';
import { usePermissions } from '@/domains/auth/hooks/use-permissions';
import { useIsCmsAvailable } from '@/domains/cms/hooks/use-is-cms-available';
import { MastraVersionNavLink } from '@/domains/configuration/components/mastra-version-nav-link';
import { useStudioConfig } from '@/domains/configuration/context/studio-config-state';
import { useNavigationCommand } from '@/lib/command';
import { useMastraPlatform } from '@/lib/mastra-platform/hooks/use-mastra-platform';
import { useStudioNav } from '@/lib/nav/studio-nav';

declare global {
  interface Window {
    MASTRA_HIDE_CLOUD_CTA: string;
    MASTRA_TEMPLATES?: string;
  }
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
  const connectSurface = useConnectSurface();
  const isConnectSurfaceMounted = connectSurface.isPending
    ? undefined
    : connectSurface.data !== undefined && connectSurface.data.status !== 'not-mounted';

  const isUserAuthenticated = authCapabilities && isAuthenticated(authCapabilities);
  const agentBuilder = useAgentBuilderSidebarVisibility();
  const isAgentBuilderActive = pathname === '/agent-builder' || pathname.startsWith('/agent-builder/');

  const openNavigationCommand = () => {
    if (isMobile) setOpenMobile(false);
    setNavigationCommandOpen(true);
  };

  const { baseUrl } = useStudioConfig();
  const { data: mcpServers } = useMCPServers();
  const { data: workspaces } = useWorkspaces();
  const { sections, bottomLinks, showsAgentBuilder } = useStudioNav({
    baseUrl,
    pathname,
    state: {
      isMastraPlatform,
      permissions: isPermissionsLoading ? undefined : { hasPermission, hasAnyPermission },
      isCmsAvailable: isCmsLoading ? undefined : isCmsAvailable,
      isConnectSurfaceMounted,
      isAgentBuilderVisible: agentBuilder.isLoading ? undefined : agentBuilder.isVisible,
      hasMcpServers: mcpServers ? mcpServers.length > 0 : undefined,
      hasWorkspaces: workspaces ? workspaces.workspaces.length > 0 : undefined,
    },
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

      {showsAgentBuilder && (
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
          {bottomLinks.map(({ isActive, ...link }) =>
            link.isPending ? (
              <Sidebar.NavSkeletonRow key={link.name} />
            ) : (
              <Sidebar.NavLink key={link.name} state={state} link={link} isActive={isActive} />
            ),
          )}
          <MastraVersionNavLink state={state} />
        </Sidebar.NavList>
      </Sidebar.Footer>
    </Sidebar>
  );
}
