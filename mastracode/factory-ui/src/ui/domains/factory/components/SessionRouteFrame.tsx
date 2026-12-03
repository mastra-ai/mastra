import { CardSessionFrame } from '@mastra/playground-ui/domains/factory/card-session';
import type { ReactNode } from 'react';
import { useParams } from 'react-router';

import { renderFactoryWorkspaceViewer } from '../../workspace-viewer/context/WorkspaceFilesProvider';
import { UserSessionSharing } from '../../workspaces/components/UserSessionSharing';
import { useOpenSession } from '../hooks/useOpenSession';
import { RouterCardPanelHost } from './RouterCardPanelHost';
import { SessionContextMenu } from './SessionContextMenu';
import { ThreadSubscriptionsRefresh } from './ThreadSubscriptionsRefresh';

/** One frame for a card draft and its thread, so a Start keeps the header and panel mounted. */
export function SessionRouteFrame({ children }: { children: ReactNode }) {
  const { factoryId = '' } = useParams<{ factoryId: string }>();
  const { session, isUserThread, title, loading } = useOpenSession();
  return (
    <RouterCardPanelHost factoryId={factoryId}>
      <CardSessionFrame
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
