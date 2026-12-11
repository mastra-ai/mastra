import { relatedSessionIds } from '@mastra/playground-ui/domains/factory';
import { CardSessionFrame, useContinuedCardDraftId } from '@mastra/playground-ui/domains/factory/card-session';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useThreadWorkspacePath } from '../../workspace-viewer/hooks/useThreadWorkspacePath';
import { useCardSessionPanel } from '@mastra/react/hooks/factory';
import type { ReactNode } from 'react';
import { useParams } from 'react-router';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { useFactoryAuth } from '../../../../hooks/useFactoryAuth';
import { renderFactoryWorkspaceViewer } from '../../workspace-viewer/context/WorkspaceFilesProvider';
import { UserSessionSharing } from '../../workspaces/components/UserSessionSharing';
import { useLiveSessions } from '../hooks/useLiveSessions';
import { useOpenSession } from '../hooks/useOpenSession';
import { useSessionSubscriptions } from '../hooks/useSessionSubscriptions';
import { CardDraftPanelOverview } from './CardDraftPanelOverview';
import { CardPanelSourceDescription } from './CardPanelSourceDescription';
import { RouterCardPanelHost } from './RouterCardPanelHost';
import { SessionContextMenu } from './SessionContextMenu';
import { ThreadSubscriptionsRefresh } from './ThreadSubscriptionsRefresh';

const NO_SESSIONS: readonly string[] = [];

/**
 * One frame for a card draft and its thread, so a Start keeps the header and panel mounted.
 * Reads the card session with `useCardSessionPanel`, adding what only Factory serves: the session's
 * own record, its repository and pull requests, the related sessions still open, and the card's
 * source and repository.
 */
export function SessionRouteFrame({ children }: { children: ReactNode }) {
  const { factoryId = '' } = useParams<{ factoryId: string }>();
  const { session, isUserThread, title, loading } = useOpenSession();
  const { workItemId, sessionId, threadId } = useSessionHost();
  const viewerId = useFactoryAuth().data?.user?.userId;
  const subscriptions = useSessionSubscriptions();
  const draftedWorkItemId = useContinuedCardDraftId();
  const panel = useCardSessionPanel(factoryId, {
    workItemId,
    sessionId,
    threadId,
    draftedWorkItemId,
    viewerId,
    session: { title, userThread: isUserThread, loading },
    subscriptions,
  });
  const { item, sessionItems } = panel.sessionCard;
  const liveSessions = useLiveSessions(item ? relatedSessionIds(item, sessionItems) : NO_SESSIONS);
  const projectFailed = useFactoryQuery(factoryId).isLoadingError;
  const { workspacePath } = useThreadWorkspacePath();
  return (
    <RouterCardPanelHost factoryId={factoryId}>
      <CardSessionFrame
        panel={panel}
        workspacePath={workspacePath}
        stageNote={projectFailed ? "Couldn't load the factory" : undefined}
        liveSessions={liveSessions}
        description={(card, repository) => (
          <CardPanelSourceDescription
            factoryId={factoryId}
            item={card}
            repository={repository.repository}
            repositoryFailed={repository.failed}
          />
        )}
        draftOverview={(card, boards) => <CardDraftPanelOverview factoryId={factoryId} item={card} {...boards} />}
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
