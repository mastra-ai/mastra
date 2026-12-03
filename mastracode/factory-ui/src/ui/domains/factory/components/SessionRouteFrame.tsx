import { SessionPanelSubject } from '@mastra/playground-ui/domains/factory';
import { CardSessionFrame } from '@mastra/playground-ui/domains/factory/card-session';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useThreadWorkspacePath } from '../../workspace-viewer/hooks/useThreadWorkspacePath';
import { useCardControls, useDraftCard, useSessionCard } from '@mastra/react/hooks/factory';
import type { ReactNode } from 'react';
import { useParams } from 'react-router';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { useFactoryAuth } from '../../../../hooks/useFactoryAuth';
import { renderFactoryWorkspaceViewer } from '../../workspace-viewer/context/WorkspaceFilesProvider';
import { UserSessionSharing } from '../../workspaces/components/UserSessionSharing';
import { useOpenSession } from '../hooks/useOpenSession';
import { useSessionSubscriptions } from '../hooks/useSessionSubscriptions';
import { CardDraftPanelOverview } from './CardDraftPanelOverview';
import { RouterCardPanelHost } from './RouterCardPanelHost';
import { SessionContextMenu } from './SessionContextMenu';
import { SessionRoutePanelOverview } from './SessionRoutePanel';
import { ThreadSubscriptionsRefresh } from './ThreadSubscriptionsRefresh';

/** Why the card's stage can't be moved, as the header says next to it. */
function stageNote(boardsFailed: boolean, projectFailed: boolean): string | undefined {
  if (boardsFailed) return "Couldn't load the board";
  if (projectFailed) return "Couldn't load the factory";
  return undefined;
}

/**
 * One frame for a card draft and its thread, so a Start keeps the header and panel mounted.
 * Reads the card, project, viewer, workspace and the card's moves here, passes the values to the
 * shared frame, and picks the panel parts' skeletons and errors.
 */
export function SessionRouteFrame({ children }: { children: ReactNode }) {
  const { factoryId = '' } = useParams<{ factoryId: string }>();
  const { session, isUserThread, title, loading } = useOpenSession();
  const { workItemId, sessionId, threadId } = useSessionHost();
  const draft = useDraftCard(factoryId, workItemId);
  const sessionCard = useSessionCard(factoryId, sessionId, threadId);
  const subscriptions = useSessionSubscriptions();
  const projectFailed = useFactoryQuery(factoryId).isLoadingError;
  const viewerId = useFactoryAuth().data?.user?.userId;
  // Only a card's stage bar reads who holds the cards and moves them.
  const shownCard = workItemId ? draft.item : sessionCard.item;
  const controls = useCardControls(shownCard ? factoryId : undefined, viewerId);
  const { workspacePath } = useThreadWorkspacePath();
  return (
    <RouterCardPanelHost factoryId={factoryId}>
      <CardSessionFrame
        draft={workItemId ? { item: draft.item, board: draft.board } : undefined}
        draftOverview={
          workItemId && draft.item ? (
            <CardDraftPanelOverview factoryId={factoryId} item={draft.item} catalog={draft.catalog} />
          ) : undefined
        }
        sessionCard={sessionCard}
        workspacePath={workspacePath}
        stageNote={stageNote(sessionCard.boardsFailed, projectFailed)}
        controls={controls}
        pullRequests={{
          repository: subscriptions.session.repository?.slug,
          subscriptions: subscriptions.links.subscriptions,
        }}
        // No title until the card is known: the session's own would flash, then go.
        sessionTitle={sessionCard.loading ? undefined : title}
        panelSubject={lead =>
          sessionCard.loading ? (
            <SessionPanelSubject.Skeleton lead={lead} />
          ) : !sessionCard.item && loading ? (
            <SessionPanelSubject.Skeleton lead={lead} userThread={isUserThread} />
          ) : (
            <SessionPanelSubject lead={lead} fallback={{ title, userThread: isUserThread }} />
          )
        }
        panelOverview={workspace => (
          <SessionRoutePanelOverview
            factoryId={factoryId}
            card={sessionCard}
            subscriptions={subscriptions}
            workspace={workspace}
          />
        )}
        renderViewer={renderFactoryWorkspaceViewer}
        contextMenu={(sessions, openSessionId) =>
          factoryId ? (
            <SessionContextMenu factoryId={factoryId} sessions={sessions} openSessionId={openSessionId} />
          ) : null
        }
        sessionMenu={
          isUserThread && factoryId && session ? (
            <UserSessionSharing factoryId={factoryId} session={session} />
          ) : undefined
        }
      >
        <ThreadSubscriptionsRefresh />
        {children}
      </CardSessionFrame>
    </RouterCardPanelHost>
  );
}
