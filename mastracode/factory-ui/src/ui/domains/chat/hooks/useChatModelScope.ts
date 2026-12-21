import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { ChatThreadMessagesContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/ChatThreadMessagesContext';
import { useChatModelFactoryId } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatModelCatalog';
import { useChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatSessionContext';
import { useChatModelCatalogRead } from '@mastra/react/hooks/factory';
import { useContext } from 'react';

import { useFactoryProjectQuery } from '../../../../hooks/useFactoryDefaultModel';

/** The open chat's payer and model catalog, read for the session the agent controller runs. */
export function useChatModelScope() {
  const { kind, draftSessionId, sessionId, resourceId, sessionThreadId, resourceReady } = useChatSessionContext();
  const { userSession, viewer } = useSessionHost().data;
  // The displayed thread decides billing; the session-primary thread is only a fallback.
  const displayedThreadId = useContext(ChatThreadMessagesContext)?.threadId;
  const factoryId = useChatModelFactoryId();
  const projectQuery = useFactoryProjectQuery(factoryId);
  const viewerUserId = viewer?.user?.userId;
  // Only a viewer who may take a teammate's session over needs to see what their own keys would pay for.
  const mayTakeOver =
    userSession?.capabilities?.takeOwnership === true &&
    viewerUserId !== undefined &&
    userSession.userId !== viewerUserId;
  const read = useChatModelCatalogRead(
    {
      factoryId,
      kind,
      draftSessionId,
      sessionId,
      resourceId,
      threadId: displayedThreadId ?? sessionThreadId ?? sessionId,
      resourceReady,
      readViewerModels: mayTakeOver,
    },
    projectQuery,
  );
  return { ...read, factoryId, projectQuery };
}
