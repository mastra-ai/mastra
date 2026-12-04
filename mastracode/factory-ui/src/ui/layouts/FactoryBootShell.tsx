import { AppShellSkeleton } from '@mastra/playground-ui/new/layout/app-shell';
import { SIDEBAR_WIDTHS, Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';
import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';
import { Factory as FactoryIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { matchPath, useLocation } from 'react-router';

import { SettingsAccountLink } from '../domains/auth/components/SidebarSettingsLink';
import { FactoryNav } from '../domains/factory/components/FactorySection';
import { SettingsNavigation } from '../domains/settings/components/SettingsNavigation';
import { isSettingsPath } from '../domains/settings/hooks/useSettingsOpen';
import { MobileHeaderFrame } from './MobileHeader';
import {
  isStoredBoolean,
  navMemoryKeys,
  useLastFactory,
  useLastKnownAccount,
  useLastKnownBoards,
  useLastKnownCanCreateBoard,
  useLastKnownFactoryName,
  useLastKnownHasKnowledge,
  useLastKnownHasRepositories,
} from './navMemory';

/** The sidebar's saved state, shared with `AppLayout`, so a collapsed sidebar boots collapsed. */
export const SIDEBAR_STORAGE_KEY = 'mastracode-web';

/**
 * Factory's shell while the app boots (sign-in, factories): `AppLayout`'s frame from the first frame. Nav items
 * aren't data, so they render for real: Settings routes get the settings nav, elsewhere the main nav as the sidebar
 * showed it last time (the Factory's name, New session, its boards by name, New board, Knowledge, Sessions, the
 * account), read from `navMemory`. Skeleton rows only stand in for what a first visit hasn't seen yet. `children`
 * fills the content area, which otherwise stays empty until the page draws its own loading state.
 */
export function FactoryBootShell({ label = 'Loading Factory', children }: { label?: string; children?: ReactNode }) {
  const { pathname } = useLocation();
  const lastFactory = useLastFactory();
  const routeFactory = matchPath('/factories/:factoryId/*', pathname)?.params.factoryId;
  const factoryId = routeFactory ?? lastFactory;
  const settings = Boolean(routeFactory) && isSettingsPath(pathname);
  const factoryName = useLastKnownFactoryName(factoryId, undefined);
  const account = useLastKnownAccount(undefined);

  return (
    <div className="bg-sidebar flex h-dvh flex-col">
      <div className="min-h-0 flex-1">
        <AppShellSkeleton
          label={label}
          sidebar={{ storageKey: SIDEBAR_STORAGE_KEY, collapsedWidth: 0, collapseBelow: SIDEBAR_WIDTHS.min }}
          mobileHeader={<MobileHeaderFrame />}
          header={
            <Sidebar.CommandHeader>
              <div className="h-control-sm text-label [&>svg]:size-icon-sm flex min-w-0 items-center gap-1 [&>svg]:shrink-0">
                <FactoryIcon aria-hidden />
                {factoryName ? (
                  <Txt tone="ink" as="span" variant="caption" className="min-w-0 truncate">
                    {factoryName}
                  </Txt>
                ) : (
                  <SkeletonText line="text-caption" className="h-3 w-24 motion-reduce:before:animate-none" />
                )}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-0.5">
                <Sidebar.SearchTrigger disabled />
                <Sidebar.Trigger />
              </div>
            </Sidebar.CommandHeader>
          }
          nav={
            <>
              <span role="status" aria-label={label} className="sr-only" />
              {settings ? (
                <SettingsNavigation factoryId={routeFactory} />
              ) : (
                factoryId && <BootMainNav factoryId={factoryId} />
              )}
            </>
          }
          footer={
            factoryId && account !== undefined ? (
              <Sidebar.NavList>
                <SettingsAccountLink factoryId={factoryId} account={account} />
              </Sidebar.NavList>
            ) : (
              <Sidebar.NavSkeleton label="Checking sign-in" rows={1} />
            )
          }
        >
          {children}
        </AppShellSkeleton>
      </div>
    </div>
  );
}

/** `AppSidebar`'s main nav as it stood last time for the Factory. */
function BootMainNav({ factoryId }: { factoryId: string }) {
  const boards = useLastKnownBoards(factoryId, undefined);
  const canAddBoard = useLastKnownCanCreateBoard(factoryId, undefined);
  const hasRepositories = useLastKnownHasRepositories(factoryId, undefined);
  const hasKnowledge = useLastKnownHasKnowledge(factoryId, undefined);
  const sessionsShown = useLastKnown(navMemoryKeys.sessionsShown(factoryId), undefined, isStoredBoolean);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {hasRepositories && (
        <Sidebar.NavList>
          <Sidebar.NavLink
            render={
              <button type="button" disabled>
                <IconPlusMedium />
                <Sidebar.NavLabel>New session</Sidebar.NavLabel>
              </button>
            }
          />
        </Sidebar.NavList>
      )}
      <section className="flex min-h-0 flex-1 flex-col gap-4" aria-label="Navigation">
        <FactoryNav
          factoryId={factoryId}
          boards={boards}
          canAddBoard={canAddBoard}
          newBoardPending={canAddBoard === undefined}
          hasKnowledge={hasKnowledge}
        />
        {sessionsShown && (
          <section className="flex flex-col gap-2" aria-label="Sessions">
            <Sidebar.NavHeader className="mt-0">Sessions</Sidebar.NavHeader>
            <Sidebar.NavSkeleton label="Loading sessions" description />
          </section>
        )}
      </section>
    </div>
  );
}
