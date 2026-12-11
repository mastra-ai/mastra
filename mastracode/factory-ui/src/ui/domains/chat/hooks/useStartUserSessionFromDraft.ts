import type { MastraDBMessage } from '@mastra/core/agent-controller';
import type { DraftSessionStart } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/DraftSessionStartContext';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useChatModels } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatModels';
import { useChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatSessionContext';
import { useDraftSessionStart } from '@mastra/playground-ui/domains/factory/session/thread/chat/hooks/useDraftSessionStart';
import { useQueryClient } from '@tanstack/react-query';

import { INITIAL_THREAD_MESSAGE_LIMIT, queryKeys } from '../../../../api/keys';
import { addCachedSession } from '../../../../hooks/useWorkspaces';
import { createUserSession } from '../../workspaces/services/user-sessions';
import { AGENT_CONTROLLER_ID } from '../services/constants';

/** Starts the person's own session from a new-session draft, under the draft's id. */
export function useStartUserSessionFromDraft(): DraftSessionStart {
  const { baseUrl, factorySessionState } = useChatSessionContext();
  const { activeModelId } = useChatModels();
  const { factoryProjectId } = useSessionHost();
  const queryClient = useQueryClient();
  const projectRepositoryId = factorySessionState?.projectRepositoryId;

  return useDraftSessionStart({
    ready: factoryProjectId !== undefined && projectRepositoryId !== undefined,
    createSession: async ({ draftId, prompt }) => {
      if (!factoryProjectId || !projectRepositoryId) throw new Error("the session's repository is not known");
      if (!activeModelId) throw new Error('Session configuration is not ready');
      const session = await createUserSession(baseUrl, projectRepositoryId, {
        sessionId: draftId,
        title: prompt,
        // A session someone opens for themselves stays theirs until they share it.
        visibility: 'private',
      });
      queryClient.setQueryData(queryKeys.userSession(draftId), session);
      addCachedSession(queryClient, factoryProjectId, session);
      // A new session has no history, so the thread opens on an empty transcript
      // instead of waiting on a history read the session cannot answer yet.
      queryClient.setQueryData<MastraDBMessage[]>(
        queryKeys.agentControllerThreadMessages(AGENT_CONTROLLER_ID, draftId, draftId, INITIAL_THREAD_MESSAGE_LIMIT),
        [],
      );
      return { sessionId: draftId, threadId: draftId };
    },
  });
}
