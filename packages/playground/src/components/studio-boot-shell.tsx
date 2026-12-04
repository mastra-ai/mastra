import { Header } from '@mastra/playground-ui/components/Header';
import { LogoWithoutText } from '@mastra/playground-ui/components/Logo';
import { Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';
import { IconMaintenance } from '@mastra/playground-ui/icons/central/IconMaintenance';
import { IconPackage } from '@mastra/playground-ui/icons/central/IconPackage';
import { AppShellSkeleton } from '@mastra/playground-ui/new/layout/app-shell';

import {
  isStoredMastraVersion,
  mastraVersionMemoryKey,
} from '@/domains/configuration/components/mastra-version-memory';
import { useStudioConfig } from '@/domains/configuration/context/studio-config-state';
import { useMastraPlatform } from '@/lib/mastra-platform/hooks/use-mastra-platform';
import { AGENT_BUILDER_URL, useStudioNav } from '@/lib/nav/studio-nav';
import { getExpectedStudioBaseUrl } from '@/lib/studio-endpoint';

const LABEL = 'Loading Studio';

/** The app's path, without the studio base path; the boot shell renders outside the router. */
function currentAppPath() {
  const basePath = (window.MASTRA_STUDIO_BASE_PATH ?? '').replace(/\/$/, '');
  const { pathname } = window.location;
  if (basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`))) {
    return pathname.slice(basePath.length) || '/';
  }
  return pathname;
}

/**
 * Studio's shell while it boots (config, permissions): the real frame, brand, search, toggle and nav from the first
 * frame, so nothing moves when the app takes over. Which nav items show depends on the user's permissions, which
 * aren't known yet: the nav shows the items this server showed last time, and on a first visit the items that need no
 * permission, with skeleton rows in place of gated ones (`useStudioNav`).
 */
export function StudioBootShell() {
  const config = useStudioConfig();
  const baseUrl = config.baseUrl || getExpectedStudioBaseUrl();
  const { isMastraPlatform } = useMastraPlatform();
  const pathname = currentAppPath();
  const { sections, bottomLinks, showsAgentBuilder } = useStudioNav({
    baseUrl,
    pathname,
    state: { isMastraPlatform },
  });
  const version = useLastKnown(mastraVersionMemoryKey(baseUrl), undefined, isStoredMastraVersion);

  return (
    <div className="h-screen bg-sidebar">
      <AppShellSkeleton
        label={LABEL}
        header={
          <>
            <Sidebar.Header collapsedLogo={<LogoWithoutText className="size-6" />}>
              <Sidebar.Brand logo={<LogoWithoutText className="size-6" />} title="Mastra Studio" />
              <Sidebar.SearchTrigger aria-label="Search and navigate" disabled />
              <Sidebar.Trigger />
            </Sidebar.Header>
            {showsAgentBuilder && (
              <Sidebar.NavList className="mb-1">
                <Sidebar.NavLink
                  link={{ name: 'Agent Builder', url: AGENT_BUILDER_URL, icon: <IconMaintenance /> }}
                  isActive={pathname === AGENT_BUILDER_URL || pathname.startsWith(`${AGENT_BUILDER_URL}/`)}
                />
              </Sidebar.NavList>
            )}
          </>
        }
        nav={
          <>
            <span role="status" aria-label={LABEL} className="sr-only" />
            <Sidebar.Sections
              sections={sections}
              visibilityStorageKey="mastra:studio:sidebar-visibility"
              customizable
            />
          </>
        }
        footer={
          <Sidebar.NavList>
            {bottomLinks.map(({ isActive, ...link }) =>
              link.isPending ? (
                <Sidebar.NavSkeletonRow key={link.name} />
              ) : (
                <Sidebar.NavLink key={link.name} link={link} isActive={isActive} />
              ),
            )}
            {version === undefined ? (
              <Sidebar.NavSkeletonRow />
            ) : version === null ? null : (
              <Sidebar.NavLink
                link={{ name: `Version ${version}`, url: '#' }}
                render={
                  <button type="button" disabled>
                    <IconPackage />
                    <Sidebar.NavLabel>
                      <span className="tabular-nums">Version {version}</span>
                    </Sidebar.NavLabel>
                  </button>
                }
              />
            )}
          </Sidebar.NavList>
        }
      >
        {/* Every page opens with this bar; holding it keeps the page from dropping in under it. */}
        <Header className="min-h-header-default shrink-0" />
      </AppShellSkeleton>
    </div>
  );
}
