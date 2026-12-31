import type { WorkItem } from '@mastra/client-js';
import type { CardSessionPanel } from '@mastra/react/hooks/factory';
import type { ReactNode } from 'react';

import { CardPanelDescription } from '../card-panel/card-description';
import { CardPanelBoardsError, CardPanelPullRequestsError } from '../card-panel/card-overview';
import type { CardPanelRepository } from '../card-panel/card-panel-host';
import { CardPhasesPanel } from '../card-panel/card-phases-panel';
import { SessionCardContext } from '../card-panel/session-card-context';
import { SessionPanelOverview } from '../card-panel/session-panel-overview';
import { SessionPanelSubject } from '../card-panel/session-panel-subject';
import { ChatPageLayout } from '../session/frame/chat-page-layout';
import { WorkspaceFilesProvider } from '../session/frame/workspace-files-provider';
import { WorkspaceFilesToggle } from '../session/frame/workspace-files-toggle';
import type {
  WorkspacePanelPage,
  WorkspaceSlot,
  WorkspaceViewerRenderer,
} from '../session/frame/workspace-panel-context';
import { WorkspacePanelDock } from '../session/frame/workspace-panel-dock';
import { WorkspaceSectionSkeleton } from '../session/frame/workspace-section/workspace-section';
import { CardDraftOverview } from './card-draft-overview';
import type { CardDraftOverviewProps } from './card-draft-overview';
import { useCardDraftFrame } from './use-card-draft-frame';
import { useCardSessionFrame } from './use-card-session-frame';
import type { CardSession } from './use-card-session-frame';

/** What a session page draws around its transcript. */
export interface SessionFrameSlots {
  panel: WorkspacePanelPage | undefined;
  title?: ReactNode;
  titleMenu?: ReactNode;
  headerCenter?: ReactNode;
}

/** The session page's header and side panel around `children`. */
export function SessionFrame({
  slots: { panel, title, titleMenu, headerCenter },
  renderViewer,
  children,
}: {
  slots: SessionFrameSlots;
  /** Draws the thread's workspace in the panel; without one the panel shows only its page. */
  renderViewer?: WorkspaceViewerRenderer;
  children: ReactNode;
}) {
  return (
    <WorkspaceFilesProvider page={panel} renderViewer={renderViewer}>
      <ChatPageLayout
        title={title}
        titleMenu={titleMenu}
        headerCenter={headerCenter}
        headerActions={<WorkspaceFilesToggle />}
        dockActions={actions => <WorkspacePanelDock>{actions}</WorkspacePanelDock>}
      >
        {children}
      </ChatPageLayout>
    </WorkspaceFilesProvider>
  );
}

/** The repository the card's session works in, as the card's body needs it. */
export interface CardDescriptionRepository {
  repository: CardPanelRepository | undefined;
  /** The repository couldn't be read, so a source needing it has no body to show. */
  failed: boolean;
}

/** The draft panel's boards, as `CardDraftOverview` takes them. */
export type CardDraftBoards = Pick<CardDraftOverviewProps, 'boards' | 'boardsError'>;

export interface CardSessionFrameProps {
  /** The card session's values: `useCardSessionPanel` from `@mastra/react`. */
  panel: CardSessionPanel;
  /** The open session's workspace; the side panel shows only for a thread that has one. */
  workspacePath?: string;
  /**
   * Why the card's stage can't be moved, besides its board, e.g. "Couldn't load the factory": the
   * header then shows the stage with this note instead of the stage bar.
   */
  stageNote?: string;
  /**
   * The sessions out of `relatedSessionIds(item, sessionItems)` the viewer can still open: a related
   * card links to its session only then. Hosts that can't tell omit the value.
   */
  liveSessions?: readonly string[];
  /** The card's body, e.g. read from its source. Without it the panel shows the card's own description. */
  description?: (item: WorkItem, repository: CardDescriptionRepository) => ReactNode;
  /** The draft panel's body, for a host with more to show of the card. Without it the panel shows `CardDraftOverview`. */
  draftOverview?: (item: WorkItem, boards: CardDraftBoards) => ReactNode;
  /** A menu switching between the card's sessions; the frame adds a link to the one at work. */
  contextMenu?: (sessions: readonly CardSession[], openSessionId: string) => ReactNode;
  /** The title menu of a session whose card holds no other, e.g. sharing it. */
  sessionMenu?: ReactNode;
  /** Draws the thread's workspace in the panel. */
  renderViewer?: WorkspaceViewerRenderer;
  children: ReactNode;
}

const NO_SESSIONS: readonly string[] = [];

/**
 * One frame for a card's draft and the thread it starts, so a Start keeps the header and panel
 * mounted. The host reads the page with `useCardSessionPanel` from `@mastra/react`, passing
 * `draftedWorkItemId: useContinuedCardDraftId()` so the drafted card, which the navigation from its draft
 * names in `SessionHost.location.state`, shows until the thread's own is read, and passes the result as
 * `panel`; the frame picks each part's skeleton, error or data, and
 * hands the card to the thread below it through `SessionCardContext`. Needs a `CardPanelHostContext`
 * above it, and `SessionHost.workItemId` set on a card's draft.
 */
export function CardSessionFrame({
  panel,
  workspacePath,
  stageNote,
  liveSessions = NO_SESSIONS,
  description,
  draftOverview,
  contextMenu,
  sessionMenu,
  renderViewer,
  children,
}: CardSessionFrameProps) {
  const { draft, sessionCard, subject, overview } = panel;
  const cardBody = (item: WorkItem, repository: CardDescriptionRepository) =>
    description?.(item, repository) ?? <CardPanelDescription item={item} />;

  const sidePanels = (workspace: WorkspaceSlot | undefined) => {
    if (overview.status === 'pending') return workspace ? <WorkspaceSectionSkeleton /> : null;
    const { item, boards } = sessionCard;
    return (
      <>
        {workspace?.({ repository: overview.repository?.slug })}
        {item && !overview.cardFailed ? (
          <CardPhasesPanel
            item={item}
            boards={boards}
            boardsError={overview.boardsFailed ? <CardPanelBoardsError /> : undefined}
          />
        ) : null}
      </>
    );
  };
  const panelOverview = () => {
    if (overview.status === 'pending') return <SessionPanelOverview.Skeleton />;
    const { item } = sessionCard;
    return (
      <SessionPanelOverview
        repository={overview.repository}
        subscriptions={overview.subscriptions}
        description={
          item ? cardBody(item, { repository: overview.repository, failed: overview.repositoryFailed }) : undefined
        }
        liveSessions={liveSessions}
        cardError={overview.cardFailed ? <SessionPanelOverview.CardError /> : undefined}
        pullRequestsError={
          overview.pullRequestsFailed ? requests => <CardPanelPullRequestsError {...requests} /> : undefined
        }
        boardsError={overview.boardsFailed ? <CardPanelBoardsError /> : undefined}
      />
    );
  };

  const thread = useCardSessionFrame({
    sessionCard,
    workspacePath,
    stageNote: panel.boardsFailed ? "Couldn't load the board" : stageNote,
    controls: panel.controls,
    pullRequests: panel.pullRequests,
    sessionTitle: panel.sessionTitle,
    panelSubject: lead =>
      subject.status === 'pending' ? (
        <SessionPanelSubject.Skeleton lead={lead} userThread={subject.userThread} />
      ) : (
        <SessionPanelSubject lead={lead} fallback={{ title: subject.title, userThread: subject.userThread }} />
      ),
    panelOverview,
    sidePanels,
    contextMenu,
    sessionMenu,
  });

  const draftItem = draft?.item;
  const draftBoards: CardDraftBoards | undefined = draft && {
    boards: draft.boards,
    boardsError: draft.boardsFailed ? <CardPanelBoardsError /> : undefined,
  };
  const slots =
    useCardDraftFrame(draft, {
      overview:
        draftItem && draftBoards
          ? (draftOverview?.(draftItem, draftBoards) ?? (
              <CardDraftOverview
                item={draftItem}
                {...draftBoards}
                repository={undefined}
                description={cardBody(draftItem, { repository: undefined, failed: false })}
              />
            ))
          : undefined,
      panels: draftItem && draftBoards ? <CardPhasesPanel item={draftItem} {...draftBoards} /> : undefined,
      controls: panel.controls,
    }) ?? thread;

  return (
    <SessionCardContext.Provider value={sessionCard}>
      <SessionFrame slots={slots} renderViewer={renderViewer}>
        {children}
      </SessionFrame>
    </SessionCardContext.Provider>
  );
}
