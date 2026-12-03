import { CardSessionFrame } from '@mastra/playground-ui/domains/factory/card-session';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useThreadWorkspacePath } from '@mastra/playground-ui/domains/factory/session/thread/workspace-viewer/hooks/useThreadWorkspacePath';
import { useDraftCard, useSessionCard } from '@mastra/react/hooks/factory';
import type { ReactNode } from 'react';
import { useParams } from 'react-router';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { useFactoryAuth } from '../../../../hooks/useFactoryAuth';
import { renderFactoryWorkspaceViewer } from '../../workspace-viewer/context/WorkspaceFilesProvider';
import { UserSessionSharing } from '../../workspaces/components/UserSessionSharing';
import { useOpenSession } from '../hooks/useOpenSession';
import { CardDraftPanelOverview } from './CardDraftPanelOverview';
import { RouterCardPanelHost } from './RouterCardPanelHost';
import { SessionContextMenu } from './SessionContextMenu';
import { ThreadSubscriptionsRefresh } from './ThreadSubscriptionsRefresh';

/**
 * One frame for a card draft and its thread, so a Start keeps the header and panel mounted.
 * Reads the card, project, viewer and workspace here and passes the values to the shared frame.
 */
export function SessionRouteFrame({ children }: { children: ReactNode }) {
  const { factoryId = '' } = useParams<{ factoryId: string }>();
  const { session, isUserThread, title, loading } = useOpenSession();
  const { workItemId, sessionId, threadId } = useSessionHost();
  const draft = useDraftCard(factoryId, workItemId);
  const sessionCard = useSessionCard(factoryId, sessionId, threadId);
  const projectFailed = useFactoryQuery(factoryId).isLoadingError;
  const viewerId = useFactoryAuth().data?.user?.userId;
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
        projectFailed={projectFailed}
        viewerId={viewerId}
        renderViewer={renderFactoryWorkspaceViewer}
        session={{ title, loading, userThread: isUserThread }}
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
