import { useBoardCatalog } from '@mastra/react/hooks/factory';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { useParams } from 'react-router';
import type { InstalledBoardInfo } from '../../api/types';
import { ConnectRepositoryEmptyState } from '../domains/factory/components/ConnectRepositoryEmptyState';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { useSidebarHeaderSlots } from '../domains/chat/components/useSidebarHeaderSlots';
import { useActiveFactory } from '../domains/workspaces/components/FactoryLayout';
import type { BoardKind } from '@mastra/playground-ui/domains/factory';
import type { FactoryProject } from '../domains/workspaces/services/github';
import { BoardNavigationProvider } from '@mastra/playground-ui/domains/factory';
import { HostedBoard } from './board/HostedBoard';
import { useRouterBoardNavigation } from './board/useRouterBoardNavigation';
import { BoardLoadingSkeleton } from '../domains/factory/components/BoardLoadingSkeleton';
import { LoadErrorState } from '../ui/LoadErrorState';

/**
 * Factory › Board: an org-wide grouped list of the repository's work items. The
 * Intake column merges persisted `intake` cards with live GitHub/Linear
 * candidates (issues and PRs that have no record yet — records are
 * materialized only when someone acts on them). Everything enters through
 * Intake and moves through the system from there. Cards move between columns
 * by drag-and-drop or the card menu; moves only file/move cards, never start
 * agent runs.
 */
export function WorkBoardPage() {
  return <BoardLayout kind="work" />;
}

export function CustomBoardPage() {
  const { boardId } = useParams<{ boardId: string }>();
  return <BoardLayout kind={boardId ?? ''} />;
}

function BoardLayout({ kind }: { kind: string }) {
  const factory = useActiveFactory();
  const slots = useSidebarHeaderSlots();
  return (
    <PageLayout variant="page" body="fixed" {...slots}>
      <Board factory={factory} kind={kind} />
    </PageLayout>
  );
}

function Board({ factory, kind }: { factory: FactoryProject; kind: BoardKind }) {
  const catalog = useBoardCatalog(factory.id);
  if (catalog.isPending) {
    return <BoardLoadingSkeleton />;
  }
  if (catalog.isError) {
    return (
      <LoadErrorState
        title="Couldn’t load boards"
        error={catalog.error}
        onRetry={() => void catalog.refetch()}
        retrying={catalog.isFetching}
      />
    );
  }
  const definition = catalog.data.find(board => board.id === kind);
  if (!definition) {
    return (
      <EmptyState
        variant="fill"
        titleSlot={<span role="alert">Board unavailable: this board is not installed.</span>}
      />
    );
  }
  return <InstalledBoard factory={factory} definition={definition} boards={catalog.data} />;
}

interface InstalledBoardProps {
  factory: FactoryProject;
  definition: InstalledBoardInfo;
  boards: readonly InstalledBoardInfo[];
}

function InstalledBoard(props: InstalledBoardProps) {
  // Before the host's hooks: a board without a repository reads none of its sources.
  if (props.factory.repositories.length === 0) return <ConnectRepositoryEmptyState factoryId={props.factory.id} />;
  return <LinkedBoard {...props} />;
}

function LinkedBoard({ factory, definition, boards }: InstalledBoardProps) {
  const kind = definition.id;
  const navigation = useRouterBoardNavigation(factory.id, kind);
  return (
    <BoardNavigationProvider value={navigation}>
      <HostedBoard key={`${factory.id}:${kind}`} factory={factory} definition={definition} boards={boards} />
    </BoardNavigationProvider>
  );
}
