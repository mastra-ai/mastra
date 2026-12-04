import { AppShellSkeleton } from '@mastra/playground-ui/new/layout/app-shell';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { SIDEBAR_WIDTHS, Sidebar } from '@mastra/playground-ui/components/Sidebar';
import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import {
  BoardEmptyStateSkeleton,
  BoardLoadingSkeleton,
  FactoryBoardsNav,
  boardLayoutFromParams,
} from '@mastra/playground-ui/domains/factory';
import { IconBranch } from '@mastra/playground-ui/icons/central/IconBranch';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';
import { Factory as FactoryIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { matchPath, useLocation, useSearchParams } from 'react-router';

import { useSidebarHeaderSlots } from '../domains/chat/components/useSidebarHeaderSlots';
import { BoardSettingsButtonPending } from '../domains/factory/components/FactorySection';
import { SettingsNavigation } from '../domains/settings/components/SettingsNavigation';
import { isSettingsPath } from '../domains/settings/hooks/useSettingsOpen';
import { MobileHeaderFrame } from './MobileHeader';
import {
  boardLoadingRows,
  useLastFactory,
  useLastKnownBoardCount,
  useLastKnownCanCreateBoard,
  useLastKnownHasRepositories,
} from './navMemory';

/** The sidebar's saved state, shared with `AppLayout`, so a collapsed sidebar boots collapsed. */
export const SIDEBAR_STORAGE_KEY = 'mastracode-web';

/** Routes that open on a board, whose page the boot shell can draw: the app root lands on the Factory's board. */
const BOARD_ROUTES = [
  '/',
  '/factories/:factoryId',
  '/factories/:factoryId/work',
  '/factories/:factoryId/boards/:boardId',
];

/**
 * Factory's shell while the app boots (sign-in, factories): `AppLayout`'s frame from the first frame, drawn for the
 * route it boots into. Settings get their own nav, for real; elsewhere the main nav as it stood last time (New session,
 * the Boards with their count and actions), with skeleton rows only where data goes. A board route draws its page's
 * loading state in the content area; `children` replaces it, and other routes leave the card empty.
 */
export function FactoryBootShell({ label = 'Loading Factory', children }: { label?: string; children?: ReactNode }) {
  const { pathname } = useLocation();
  const lastFactory = useLastFactory();
  const routeFactory = matchPath('/factories/:factoryId/*', pathname)?.params.factoryId;
  const factoryId = routeFactory ?? lastFactory;
  const settings = Boolean(routeFactory) && isSettingsPath(pathname);
  const boardRoute = BOARD_ROUTES.some(route => matchPath(route, pathname));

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
                <SkeletonText line="text-caption" className="h-3 w-24" />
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
              {settings ? <SettingsNavigation factoryId={routeFactory} /> : <BootMainNav factoryId={factoryId} />}
            </>
          }
          footer={<Sidebar.NavSkeleton label="Checking sign-in" rows={1} />}
        >
          {children ?? (boardRoute ? <BootBoardPage factoryId={factoryId} /> : null)}
        </AppShellSkeleton>
      </div>
    </div>
  );
}

/** `AppSidebar`'s main nav as it stood last time for the Factory: New session, then the Boards loading. */
function BootMainNav({ factoryId }: { factoryId: string | undefined }) {
  const boards = useLastKnownBoardCount(factoryId, undefined);
  const canCreateBoard = useLastKnownCanCreateBoard(factoryId, undefined);
  const hasRepositories = useLastKnownHasRepositories(factoryId, undefined);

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
        <nav className="flex flex-col gap-2" aria-label="Factory">
          <FactoryBoardsNav
            boards={undefined}
            loadingRows={boardLoadingRows(boards)}
            newBoardPending={canCreateBoard !== false}
            headerAction={boards !== 0 && <BoardSettingsButtonPending />}
          />
        </nav>
      </section>
    </div>
  );
}

/** A board page while the app boots: the empty state it asks for without a repository, else the board loading. */
function BootBoardPage({ factoryId }: { factoryId: string | undefined }) {
  const slots = useSidebarHeaderSlots();
  const [params] = useSearchParams();
  const hasRepositories = useLastKnownHasRepositories(factoryId, undefined);

  return (
    <PageLayout variant="page" body="fixed" {...slots}>
      {hasRepositories === false ? (
        <BoardEmptyStateSkeleton icon={<IconBranch />} />
      ) : (
        <BoardLoadingSkeleton layout={boardLayoutFromParams(params)} />
      )}
    </PageLayout>
  );
}
