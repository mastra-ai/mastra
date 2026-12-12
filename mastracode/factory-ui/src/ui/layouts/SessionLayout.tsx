import { Outlet, useParams } from 'react-router';

import { SessionNotFound } from '../domains/chat/components/SessionNotFound';
import { ChatSessionBoundary } from '../domains/chat/context/ChatSessionProvider';
import { SessionRouteFrame } from '../domains/factory/components/SessionRouteFrame';
import { useThreadWorkspacePath } from '../domains/workspace-viewer/hooks/useThreadWorkspacePath';
import { isSessionNotFound } from '../domains/workspaces/services/user-sessions';

export function SessionLayout() {
  const { factoryId, threadId } = useParams<{ factoryId: string; threadId?: string }>();
  const { error } = useThreadWorkspacePath();

  if (error && isSessionNotFound(error)) return <SessionNotFound factoryId={factoryId} />;

  return (
    <ChatSessionBoundary threadId={threadId}>
      <SessionRouteFrame>
        <Outlet />
      </SessionRouteFrame>
    </ChatSessionBoundary>
  );
}
