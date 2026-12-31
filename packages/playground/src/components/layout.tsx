import { Button } from '@mastra/playground-ui/components/Button';
import { ErrorBoundary } from '@mastra/playground-ui/components/ErrorBoundary';
import { LogoWithoutText } from '@mastra/playground-ui/components/Logo';
import { Sidebar, useSidebar } from '@mastra/playground-ui/components/Sidebar';
import { ThemeProvider } from '@mastra/playground-ui/components/ThemeProvider';
import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { TooltipProvider } from '@mastra/playground-ui/components/Tooltip';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useIsMobile } from '@mastra/playground-ui/hooks/use-is-mobile';
import { IconMagnifyingGlass } from '@mastra/playground-ui/icons/central/IconMagnifyingGlass';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { AppShell, MainCard } from '@mastra/playground-ui/new/layout/app-shell';
import { CollapsiblePanel } from '@mastra/playground-ui/resize/collapsible-panel';
import { PanelGroup } from '@mastra/playground-ui/resize/panel-group';
import { PanelSeparator } from '@mastra/playground-ui/resize/separator';
import { useAuthCapabilities, isAuthenticated } from '@mastra/react/hooks/auth';
import type { CSSProperties } from 'react';
import { Panel, useDefaultLayout } from 'react-resizable-panels';
import { useLocation } from 'react-router';
import { AppSidebar } from './ui/app-sidebar';
import { AuthRequired } from '@/domains/auth/components/auth-required';
import { ExperimentalUIProvider } from '@/domains/experimental-ui/experimental-ui-context';
import { UI_EXPERIMENTS } from '@/domains/experimental-ui/experiments';
import { useExperimentalUIEnabled } from '@/domains/experimental-ui/use-experimental-ui-enabled';
import { ModelSetupGuide } from '@/domains/llm/components/model-setup-guide';
import { StudioGatewayCredits } from '@/domains/llm/components/studio-gateway-credits';
import { SidebarShortcuts } from '@/domains/navigation/components/sidebar-shortcuts';
import { NavigationCommand, useNavigationCommand } from '@/lib/command';
import { RouteSidePanelProvider, RouteSidePanelSlot, useRouteSidePanel } from '@/lib/route-side-panel';
import { cn } from '@/lib/utils';

function MobileNavbar() {
  const { setOpenMobile } = useSidebar();
  const { setOpen: setNavigationCommandOpen } = useNavigationCommand({ enableShortcut: false });

  const openNavigationCommand = () => {
    setOpenMobile(false);
    setNavigationCommandOpen(true);
  };

  return (
    <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-sidebar px-3 lg:hidden">
      <div className="flex min-w-0 items-center gap-3">
        <Sidebar.MobileTrigger />
        <span className="flex min-w-0 items-center gap-2">
          <LogoWithoutText className="size-[1.5rem] shrink-0" />
          <Txt variant="body-sm" font="display" as="span" wrap="nowrap">
            Mastra Studio
          </Txt>
        </span>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        tooltip="Search"
        aria-label="Search and navigate"
        onClick={openNavigationCommand}
        className="shrink-0"
      >
        <IconMagnifyingGlass />
      </Button>
    </header>
  );
}

// First visit: the panel starts collapsed; `useDefaultLayout` persists later widths.
const SIDE_PANEL_COLLAPSED_LAYOUT = { 'studio-frame': 100, 'route-side-panel': 0 };

// `Group` and `Panel` hardcode `overflow: hidden`/`auto` inline, which would clip the
// frame's rim and shadow. Only the `style` prop beats it; the frame clips its own content.
const UNCLIPPED: CSSProperties = { overflow: 'visible' };

/**
 * Hosts the page-registered side panel next to the Studio frame (outside the
 * rounded card), on desktop only: below the breakpoint each page shows its panel
 * in its own drawer, opened from its header. The page always renders under the
 * same `Panel` so crossing the breakpoint never remounts it.
 */
export function StudioFrame({ children, className }: { children: React.ReactNode; className?: string }) {
  const isMobile = useIsMobile();
  const { hasPanel, panelHandle, onPanelResize } = useRouteSidePanel();
  const { defaultLayout, onLayoutChange } = useDefaultLayout({
    id: 'studio-frame-layout-v1',
    storage: localStorage,
  });

  return (
    <div className="relative flex min-h-0 flex-1">
      <PanelGroup
        className="min-h-0 flex-1"
        style={UNCLIPPED}
        orientation="horizontal"
        defaultLayout={defaultLayout ?? SIDE_PANEL_COLLAPSED_LAYOUT}
        onLayoutChange={onLayoutChange}
      >
        <Panel id="studio-frame" className={cn('min-w-0', className)} style={UNCLIPPED}>
          {children}
        </Panel>
        {hasPanel && !isMobile && (
          <>
            {/* The separator is the gap between the two cards, so its handle sits between them. */}
            <PanelSeparator className="w-2" />
            <CollapsiblePanel
              id="route-side-panel"
              ref={panelHandle}
              direction="right"
              collapsible
              collapsedSize={0}
              hideExpandButton
              // Must fit under `maxSize` at the smallest desktop width (1024px gives ~384px):
              // CollapsiblePanel keeps its content at least `minSize` wide, so a panel capped
              // below it clips its content's left side.
              minSize={370}
              maxSize="50%"
              defaultSize={560}
              className="min-w-0"
              onResize={size => onPanelResize(size.inPixels)}
            >
              <RouteSidePanelSlot className="h-full min-h-0" />
            </CollapsiblePanel>
          </>
        )}
      </PanelGroup>
    </div>
  );
}

function LayoutContent({ children }: { children: React.ReactNode }) {
  const { data: authCapabilities, isFetched } = useAuthCapabilities();
  const { pathname } = useLocation();
  // Optimistic: render chrome by default so cold loads don't jump.
  const shouldHideSidebar = isFetched && authCapabilities?.enabled && !isAuthenticated(authCapabilities);
  const shouldShowSidebar = !shouldHideSidebar;

  return (
    <>
      <NavigationCommand />
      <AppShell
        sidebar={shouldShowSidebar ? <AppSidebar /> : undefined}
        mobileHeader={shouldShowSidebar ? <MobileNavbar /> : undefined}
      >
        <StudioFrame className="flex min-h-0 flex-1 flex-col">
          <MainCard>
            <AuthRequired>
              <StudioGatewayCredits>
                <ErrorBoundary resetKeys={[pathname]}>{children}</ErrorBoundary>
              </StudioGatewayCredits>
            </AuthRequired>
          </MainCard>
        </StudioFrame>
      </AppShell>
    </>
  );
}

export const Layout = ({ children }: { children: React.ReactNode }) => {
  const { experimentalUIEnabled } = useExperimentalUIEnabled();
  const { Link } = useLinkComponent();

  return (
    <div className="h-screen bg-sidebar">
      <Toaster position="bottom-right" />
      <ThemeProvider defaultTheme="system">
        <TooltipProvider delayDuration={0}>
          {/* Opened from any model picker's notice, so it outlives the picker. */}
          <ModelSetupGuide />
          <ExperimentalUIProvider experiments={experimentalUIEnabled ? UI_EXPERIMENTS : []}>
            <Sidebar.Provider LinkComponent={Link}>
              <SidebarShortcuts />
              <RouteSidePanelProvider>
                <LayoutContent>{children}</LayoutContent>
              </RouteSidePanelProvider>
            </Sidebar.Provider>
          </ExperimentalUIProvider>
        </TooltipProvider>
      </ThemeProvider>
    </div>
  );
};
