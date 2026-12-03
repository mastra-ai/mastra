import { useBoardSettingsScreen } from '@mastra/react/hooks/factory';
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
  const focus = readCanvasFocus(host.searchParams);
  const screen = useBoardSettingsScreen(factoryId, {
    boardId,
    // The board page's default view, so opening settings from the board reads its cache.
    phases: boardCanvasPhasesRequest(boardId),
    // The canvas lights up where a test's item goes; a rule opened from a test doesn't.
    test: focus && 'test' in focus && !('rule' in focus) ? focus.test : undefined,
    phaseOpen: phaseKey !== undefined && !focus,
    onDeleted: boards => {
      // Work, or the first board left, shows next.
      guard.release();
      const next = boardAfterDelete(boards, boardId);
      host.navigate(next ? host.boardHref(next.id) : host.homeHref(), { replace: true });
    },
  });
  const open = (next?: CanvasFocus) => host.navigate(host.configHref(boardId, undefined, next));

  if (screen.status === 'pending') {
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
  if (
    screen.status === 'error' &&
    screen.error instanceof FactoryRequestError &&
    screen.error.code === 'board_not_found'
  ) {
    return (
      <StatusFrame boardId={boardId}>
        <EmptyState
          variant="fill"
          titleSlot={<span role="alert">Board unavailable: this board is not installed.</span>}
        />
      </StatusFrame>
    );
  }
  if (screen.status === 'error') {
    return (
      <StatusFrame boardId={boardId}>
        <LoadErrorState
          title="Couldn’t load this board"
          error={screen.error}
          onRetry={screen.actions.onReload}
          retrying={screen.retrying}
        />
      </StatusFrame>
    );
  }
  const { data, actions } = screen;
  return (
    <BoardCanvas
      // A save or a reload answers with the next revision: the canvas starts over from it.
      key={`${boardId}:${data.response.board.revision ?? 'code'}`}
      factoryId={factoryId}
      boardId={boardId}
      phaseKey={phaseKey}
      {...data}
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
      onDirtyChange={guard.onDirtyChange}
      {...actions}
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
