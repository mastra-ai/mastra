import { useBoardCatalog } from '@mastra/react/hooks/factory';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import type { ReactNode } from 'react';
import { Navigate } from 'react-router';

import { LoadErrorState } from '@mastra/playground-ui/components/LoadErrorState';
import { SessionExpiredState } from '../../auth/components/SessionExpiredState';
import { useSidebarHeaderSlots } from '../../chat/components/useSidebarHeaderSlots';
import { defaultBoard } from '@mastra/playground-ui/domains/factory';
import { rememberedBoardPath } from '../services/boardViews';
import { BoardLoadingSkeleton } from './BoardLoadingSkeleton';

export function FactoryBoardLanding({ factoryId }: { factoryId: string | undefined }) {
  const catalog = useBoardCatalog(factoryId);
  const first = catalog.isSuccess ? defaultBoard(catalog.data) : undefined;
  if (first && factoryId) return <Navigate to={rememberedBoardPath(factoryId, first.id)} replace />;

  return (
    <BoardLandingLayout>
      {catalog.isPending ? (
        <BoardLoadingSkeleton />
      ) : catalog.isError ? (
        <LoadErrorState
          title="Couldn’t load boards"
          error={catalog.error}
          onRetry={() => void catalog.refetch()}
          retrying={catalog.isFetching}
          resource="this factory"
          art="factory"
          sessionExpired={<SessionExpiredState />}
        />
      ) : (
        <EmptyState
          variant="fill"
          layout="split"
          iconSlot={<EmptyStateArt name="factory" />}
          titleSlot="No boards installed."
        />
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
