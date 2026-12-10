import { Sidebar, useSidebar } from '@mastra/playground-ui/components/Sidebar';

import { SidebarSettingsLink } from './domains/auth/components/SidebarSettingsLink';
import { FactorySection } from './domains/factory/components/FactorySection';
import { SidebarMcpLink } from './domains/mcp/components/SidebarMcpLink';
import { SidebarGlobalSearchButton } from './domains/search/components/SidebarGlobalSearchButton';
import { SettingsNavigation } from './domains/settings/components/SettingsNavigation';
import { useSettingsOpen } from './domains/settings/hooks/useSettingsOpen';
import { FactorySwitcher } from './domains/workspaces/components/FactorySwitcher';
import { SessionsSection } from './domains/workspaces/components/SessionsSection';
import { SidebarNewSessionButton } from './domains/workspaces/components/SidebarNewSessionButton';

export function AppSidebar() {
  const settingsOpen = useSettingsOpen();
  const pageHeaderOwnsToggle = useSidebar().desktopState === 'collapsed';

  return (
    <Sidebar aria-label="Main sidebar" className="h-full">
      <Sidebar.CommandHeader>
        <FactorySwitcher />
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <SidebarGlobalSearchButton />
          {!pageHeaderOwnsToggle && <Sidebar.Trigger />}
        </div>
      </Sidebar.CommandHeader>
      <Sidebar.Nav aria-label={settingsOpen ? 'Settings sections' : 'Main'}>
        {settingsOpen ? (
          <SettingsNavigation />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-4">
            <SidebarNewSessionButton />
            <section className="flex min-h-0 flex-1 flex-col gap-4" aria-label="Navigation">
              <FactorySection />
              <SessionsSection />
            </section>
          </div>
        )}
      </Sidebar.Nav>
      <Sidebar.Footer aria-label="Account and settings">
        <Sidebar.NavList>
          <SidebarMcpLink />
          <SidebarSettingsLink />
        </Sidebar.NavList>
      </Sidebar.Footer>
    </Sidebar>
  );
}
