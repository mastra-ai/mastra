import { SIDEBAR_WIDTHS, Sidebar, useSidebar } from '@mastra/playground-ui/components/Sidebar';
import { useKeydown } from '@mastra/playground-ui/keyboard/use-keydown';
import { AppShell, MainCard } from '@mastra/playground-ui/new/layout/app-shell';
import { Outlet } from 'react-router';

import { ChatSessionRouteProvider } from '../domains/chat/Chat';
import { ChatOverlays } from '../domains/chat/components/ChatOverlays';
import { useServerStatus } from '../../hooks/useServerStatus';
import { OverlaysProvider } from '../lib/overlays';
import { PwaInstallBanner } from '../lib/pwa';
import { AppSidebar } from '../AppSidebar';
import { MobileHeader } from './MobileHeader';
import { ServerProblemBanner } from './ServerProblemBanner';

/** `[` toggles the sidebar, as the trigger's tooltip says. Needs the `Sidebar.Provider` context. */
function SidebarShortcuts() {
  const { toggleSidebar } = useSidebar();
  useKeydown({ '[': toggleSidebar }, { repeat: false });
  return null;
}

function AppFrame() {
  const { state, collapsedWidth } = useSidebar();
  const edgeToEdge = state === 'collapsed' && collapsedWidth === 0;
  return (
    <AppShell sidebar={<AppSidebar />} mobileHeader={<MobileHeader />} edgeToEdge={edgeToEdge}>
      <MainCard className="flex flex-col" edgeToEdge={edgeToEdge}>
        <Outlet />
      </MainCard>
    </AppShell>
  );
}

/**
 * Application frame rendered once at the router level: sidebar + page card
 * around the routed page. Pages render only their body (see `PageLayout`).
 * Mounted under `FactoryLayout` so the sidebar only ever sees a valid factory.
 * The mobile PWA install banner takes the top row so it never covers the page, and the
 * mobile sidebar opens below it.
 */
export function AppLayout() {
  const problem = useServerStatus().data?.problems[0];

  return (
    <div className="bg-sidebar flex h-dvh flex-col">
      {problem ? <ServerProblemBanner problem={problem} /> : null}
      <PwaInstallBanner />
      {/* Layout containment makes this box the containing block of the mobile sidebar's fixed layers, so the
          sidebar opens below the banners instead of over them. Under a banner the notch is already cleared,
          so the sidebar drops its own safe-area padding. */}
      <div className="min-h-0 flex-1 [contain:layout] [&:not(:first-child)_[data-sidebar-reveal-layer=panel]]:pt-0">
        <Sidebar.Provider storageKey="mastracode-web" collapsedWidth={0} collapseBelow={SIDEBAR_WIDTHS.min}>
          <SidebarShortcuts />
          <OverlaysProvider>
            <ChatSessionRouteProvider>
              <AppFrame />
              <ChatOverlays />
            </ChatSessionRouteProvider>
          </OverlaysProvider>
        </Sidebar.Provider>
      </div>
    </div>
  );
}
