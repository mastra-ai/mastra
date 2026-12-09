import { SIDEBAR_WIDTHS, Sidebar, useSidebar } from '@mastra/playground-ui/components/Sidebar';
import { useKeydown } from '@mastra/playground-ui/keyboard/use-keydown';
import { AppShell, MainCard } from '@mastra/playground-ui/new/layout/app-shell';
import { Outlet } from 'react-router';

import { ChatSessionRouteProvider } from '../domains/chat/Chat';
import { GlobalSearchOverlay } from '../domains/search/components/GlobalSearchOverlay';
import { useServerStatus } from '../../hooks/useServerStatus';
import { OverlaysProvider } from '../lib/overlays';
import { PwaInstallBanner } from '../lib/pwa';
import { AppSidebar } from '../AppSidebar';
import { GithubAppsSwitchBanner } from './GithubAppsSwitchBanner';
import { MobileHeader } from './MobileHeader';
import { ServerProblemBanner } from './ServerProblemBanner';

/** `[` toggles the sidebar, as the trigger's tooltip says. Needs the `Sidebar.Provider` context. */
function SidebarShortcuts() {
  const { toggleSidebar } = useSidebar();
  useKeydown({ '[': toggleSidebar }, { repeat: false });
  return null;
}

/** Full-width rows above the sidebar and the page. */
function AppBanners() {
  const problem = useServerStatus().data?.problems[0];
  return (
    <>
      {problem ? <ServerProblemBanner problem={problem} /> : null}
      <PwaInstallBanner />
      <GithubAppsSwitchBanner />
    </>
  );
}

function AppFrame() {
  const { state, collapsedWidth } = useSidebar();
  const edgeToEdge = state === 'collapsed' && collapsedWidth === 0;
  return (
    <AppShell banner={<AppBanners />} sidebar={<AppSidebar />} mobileHeader={<MobileHeader />} edgeToEdge={edgeToEdge}>
      <MainCard className="flex flex-col" edgeToEdge={edgeToEdge}>
        <Outlet />
      </MainCard>
    </AppShell>
  );
}

/**
 * Application frame rendered once at the router level: banners, sidebar + page card
 * around the routed page. Pages render only their body (see `PageLayout`).
 * Mounted under `FactoryLayout` so the sidebar only ever sees a valid factory.
 */
export function AppLayout() {
  return (
    <div className="bg-sidebar h-dvh">
      <Sidebar.Provider storageKey="mastracode-web" collapsedWidth={0} collapseBelow={SIDEBAR_WIDTHS.min}>
        <SidebarShortcuts />
        <OverlaysProvider globalSearch>
          <ChatSessionRouteProvider>
            <AppFrame />
            <GlobalSearchOverlay />
          </ChatSessionRouteProvider>
        </OverlaysProvider>
      </Sidebar.Provider>
    </div>
  );
}
