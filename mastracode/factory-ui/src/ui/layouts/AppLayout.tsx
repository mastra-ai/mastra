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
 * Banners take the rows above the app shell, so neither the page nor the mobile sidebar covers them.
 * The open mobile sidebar makes them inert, so they fade to show their buttons are out of reach until it closes.
 * `viewport-fit=cover` lets the app run under the notch: the frame clears it once, for whichever row is on top.
 */
export function AppLayout() {
  const problem = useServerStatus().data?.problems[0];

  return (
    <div className="bg-sidebar flex h-dvh flex-col pt-[env(safe-area-inset-top)] *:transition-opacity *:inert:opacity-50">
      {problem ? <ServerProblemBanner problem={problem} /> : null}
      <PwaInstallBanner />
      <div className="min-h-0 flex-1">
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
