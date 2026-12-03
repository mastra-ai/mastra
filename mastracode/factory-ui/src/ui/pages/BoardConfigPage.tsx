import {
  useBoardCatalog,
  useBoardPhasesQuery,
  useBoardQuery,
  useDeleteBoardMutation,
  useIntakeDryRunQuery,
  useIntakeOrderQuery,
  useIntakeRoutesQuery,
  useIntakeTestQuery,
  useResetBoardMutation,
  useSaveBoardMutation,
  useSkippedRulesQuery,
} from '@mastra/react/hooks/factory';
import {
  BoardHeaderSkeleton,
  CanvasFrame,
  PhaseFlowSkeleton,
  BoardCanvas,
  BoardSettingsTabs,
  BoardDraftProvider,
  boardAfterDelete,
  boardCanvasPhasesRequest,
  readCanvasFocus,
  useBoardSettingsHost,
} from '@mastra/playground-ui/domains/factory';
import type { CanvasFocus } from '@mastra/playground-ui/domains/factory';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import type { ReactNode } from 'react';

import { FactoryRequestError } from '@mastra/client-js';
import { BoardSettingsFocusPanel } from './board/BoardSettingsFocusPanel';
import { RouterBoardSettingsHost, useBoardSettingsLeaveGuard } from './board/RouterBoardSettingsHost';
import type { BoardSettingsLeaveGuard } from './board/RouterBoardSettingsHost';
import { usePhaseRunners } from './board/usePhaseRunners';
import { useBoardConfigRoute } from '../domains/boardConfig/hooks/useBoardConfigRoute';
import { useActiveFactory } from '../domains/workspaces/components/FactoryLayout';
import { LoadErrorState } from '../ui/LoadErrorState';

/** Factory › board › Board settings: the board's canvas, with a phase, rule or test open in its side panel. */
export function BoardConfigPage() {
  return (
    <BoardDraftProvider>
      <PageLayout variant="page" body="fixed">
        <BoardConfigBody />
      </PageLayout>
    </BoardDraftProvider>
  );
}

/** The board's canvas once it loads; until then, or when it can't, what happened in its place. */
function BoardConfigBody() {
  const factory = useActiveFactory();
  const route = useBoardConfigRoute();
  const boardId = route?.boardId ?? '';
  const guard = useBoardSettingsLeaveGuard(boardId);

  return (
    <RouterBoardSettingsHost factoryId={factory.id} repositories={factory.repositories}>
      <BoardConfigState factoryId={factory.id} boardId={boardId} phaseKey={route?.phaseKey} guard={guard} />
    </RouterBoardSettingsHost>
  );
}

function BoardConfigState({
  factoryId,
  boardId,
  phaseKey,
  guard,
}: {
  factoryId: string;
  boardId: string;
  phaseKey: string | undefined;
  guard: BoardSettingsLeaveGuard;
}) {
  const host = useBoardSettingsHost();
  const query = useBoardQuery(factoryId, boardId);
  const catalog = useBoardCatalog(factoryId);
  const routes = useIntakeRoutesQuery(factoryId);
  const order = useIntakeOrderQuery(factoryId).data;
  const skipped = useSkippedRulesQuery(factoryId).data;
  const dryRun = useIntakeDryRunQuery(factoryId).data;
  // The board page's default view, so opening settings from the board reads its cache.
  const cards = useBoardPhasesQuery(factoryId, boardCanvasPhasesRequest(boardId)).data;
  const focus = readCanvasFocus(host.searchParams);
  // The canvas lights up where a test's item goes; a rule opened from a test doesn't.
  const testSubject = focus && 'test' in focus && !('rule' in focus) ? focus.test : undefined;
  const tested = useIntakeTestQuery(factoryId, testSubject);
  const runners = usePhaseRunners(factoryId, phaseKey !== undefined && !focus);
  const save = useSaveBoardMutation(factoryId, boardId);
  const reset = useResetBoardMutation(factoryId, boardId);
  const boards = catalog.data ?? [];
  const remove = useDeleteBoardMutation(factoryId, boardId, () => {
    // The deleted board is gone from the catalog by now; Work, or the first board left, shows next.
    guard.release();
    const next = boardAfterDelete(boards, boardId);
    host.navigate(next ? host.boardHref(next.id) : host.homeHref(), { replace: true });
  });
  const open = (next?: CanvasFocus) => host.navigate(host.configHref(boardId, undefined, next));

  if (query.isPending || catalog.isPending || routes.isPending) {
    return (
      <CanvasFrame
        label="Board settings"
        tabs={<BoardSettingsTabs boardId={boardId} active="settings" />}
        header={<BoardHeaderSkeleton />}
      >
        <PhaseFlowSkeleton />
      </CanvasFrame>
    );
  }
  if (query.isError && query.error instanceof FactoryRequestError && query.error.code === 'board_not_found') {
    return (
      <StatusFrame boardId={boardId}>
        <EmptyState
          variant="fill"
          titleSlot={<span role="alert">Board unavailable: this board is not installed.</span>}
        />
      </StatusFrame>
    );
  }
  if (query.isError) {
    return (
      <StatusFrame boardId={boardId}>
        <LoadErrorState
          title="Couldn’t load this board"
          error={query.error}
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </StatusFrame>
    );
  }
  return (
    <BoardCanvas
      // A save or a reload answers with the next revision: the canvas starts over from it.
      key={`${boardId}:${query.data.board.revision ?? 'code'}`}
      factoryId={factoryId}
      boardId={boardId}
      phaseKey={phaseKey}
      response={query.data}
      boards={boards}
      rules={routes.data}
      order={order}
      dryRun={dryRun}
      skipped={skipped}
      cards={cards?.phases}
      tested={tested.data}
      runners={runners}
      focusPanel={
        focus && (
          <BoardSettingsFocusPanel
            factoryId={factoryId}
            boardId={boardId}
            focus={focus}
            onFocus={open}
            onClose={() => open()}
          />
        )
      }
      leaveRequest={guard.leaveRequest}
      onSave={save.mutateAsync}
      onReset={reset.mutateAsync}
      onDelete={remove.mutateAsync}
      onDirtyChange={guard.onDirtyChange}
      onReload={() => void query.refetch()}
    />
  );
}

/** When the board can't show, the canvas keeps its tabs and controls in place, so switching views never drops them. */
function StatusFrame({ boardId, children }: { boardId: string; children: ReactNode }) {
  return (
    <CanvasFrame
      label="Board settings"
      tabs={<BoardSettingsTabs boardId={boardId} active="settings" />}
      status={children}
    />
  );
}
