import { useBoardCatalog } from '@mastra/react/hooks/factory';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import type { ReactNode } from 'react';
import { Navigate, useSearchParams } from 'react-router';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { LoadErrorState } from '../../../ui/LoadErrorState';
import { useSidebarHeaderSlots } from '../../chat/components/useSidebarHeaderSlots';
import {
  BoardEmptyStateSkeleton,
  BoardLoadingSkeleton,
  boardLayoutFromParams,
  orderedBoards,
} from '@mastra/playground-ui/domains/factory';
import { IconBranch } from '@mastra/playground-ui/icons/central/IconBranch';
import { rememberedBoardPath } from '../services/boardViews';

export function FactoryBoardLanding({ factoryId }: { factoryId: string | undefined }) {
  const catalog = useBoardCatalog(factoryId);
  const factory = useFactoryQuery(factoryId).data;
  const [params] = useSearchParams();
  const first = catalog.isSuccess ? orderedBoards(catalog.data)[0] : undefined;
  if (first && factoryId) return <Navigate to={rememberedBoardPath(factoryId, first.id)} replace />;

  return (
    <BoardLandingLayout>
      {catalog.isPending ? (
        // The board this lands on asks for a repository first when the factory has none: hold that state's place, not
        // a board's. It shows with the catalog, together with the sidebar's boards.
        factory && factory.repositories.length === 0 ? (
          <BoardEmptyStateSkeleton icon={<IconBranch />} />
        ) : (
          <BoardLoadingSkeleton layout={boardLayoutFromParams(params)} />
        )
      ) : catalog.isError ? (
        <LoadErrorState
          title="Couldn’t load boards"
          error={catalog.error}
          onRetry={() => void catalog.refetch()}
          retrying={catalog.isFetching}
        />
      ) : (
        <EmptyState variant="fill" titleSlot="No boards installed." />
      )}
    </BoardLandingLayout>
  );
}

// A page header, so a collapsed sidebar can still be reopened from here (useSidebarHeaderSlots). `fit` gives the
// skeleton and the centered states the page's full height.
function BoardLandingLayout({ children }: { children: ReactNode }) {
  const slots = useSidebarHeaderSlots();
  return (
    <PageLayout variant="page" body="fixed" {...slots}>
      {children}
    </PageLayout>
  );
}
