import { useBoardSettingsScreen } from '@mastra/react/hooks/factory';
import {
  BoardCanvas,
  BoardDraftProvider,
  boardAfterDelete,
  boardCanvasPhasesRequest,
  readCanvasFocus,
  useBoardSettingsHost,
} from '@mastra/playground-ui/domains/factory';
import type { CanvasFocus } from '@mastra/playground-ui/domains/factory';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';

import { BoardSettingsFocusPanel } from './board/BoardSettingsFocusPanel';
import { RouterBoardSettingsHost, useBoardSettingsLeaveGuard } from './board/RouterBoardSettingsHost';
import type { BoardSettingsLeaveGuard } from './board/RouterBoardSettingsHost';
import { useBoardConfigRoute } from '../domains/boardConfig/hooks/useBoardConfigRoute';
import { useActiveFactory } from '../domains/workspaces/components/FactoryLayout';
import { LoadErrorState } from '@mastra/playground-ui/components/LoadErrorState';
import { SessionExpiredState } from '../domains/auth/components/SessionExpiredState';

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
  const guard = useBoardSettingsLeaveGuard();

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
    phaseKey,
    focus,
    onDeleted: boards => {
      // Work, or the first board left, shows next.
      guard.release();
      const next = boardAfterDelete(boards, boardId);
      host.navigate(next ? host.boardHref(next.id) : host.homeHref(), { replace: true });
    },
  });
  const open = (next?: CanvasFocus) => host.navigate(host.configHref(boardId, undefined, next));

  if (screen.status === 'pending') return <BoardCanvas.Skeleton boardId={boardId} />;
  if (screen.status === 'missing') return <BoardCanvas.Unavailable boardId={boardId} />;
  if (screen.status === 'error') {
    return (
      <BoardCanvas.Error boardId={boardId}>
        <LoadErrorState
          title="Couldn’t load this board"
          error={screen.error}
          onRetry={screen.actions.onReload}
          retrying={screen.retrying}
          resource="this factory"
          art="factory"
          sessionExpired={<SessionExpiredState />}
        />
      </BoardCanvas.Error>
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
