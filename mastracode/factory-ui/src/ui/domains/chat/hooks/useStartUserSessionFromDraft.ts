import type { MastraDBMessage } from '@mastra/core/agent-controller';
import type { DraftSessionStart } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/DraftSessionStartContext';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import type { CreateUserSessionInput } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useChatModels } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatModels';
import { useChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatSessionContext';
import { useDraftSessionStart } from '@mastra/playground-ui/domains/factory/session/thread/chat/hooks/useDraftSessionStart';
import { takeFailedDraftStart } from '@mastra/playground-ui/domains/factory/session/thread/chat/services/draftSessionStarts';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

import { INITIAL_THREAD_MESSAGE_LIMIT, queryKeys } from '../../../../api/keys';
import { addCachedSession } from '../../../../hooks/useWorkspaces';
import { createUserSession } from '../../workspaces/services/user-sessions';
import { AGENT_CONTROLLER_ID } from '../services/constants';

/**
 * Creates the person's session and caches what the server answers, so its thread opens on it. The
 * draft's route reads the session's record to open that thread instead, once the draft was left
 * while it started.
 */
export async function createCachedUserSession(
  queryClient: QueryClient,
  baseUrl: string,
  { projectId, projectRepositoryId, ...options }: CreateUserSessionInput,
) {
  const session = await createUserSession(baseUrl, projectRepositoryId, options);
  queryClient.setQueryData(queryKeys.userSession(options.sessionId), session);
  addCachedSession(queryClient, projectId, session);
  // A new session has no history, so the thread opens on an empty transcript
  // instead of waiting on a history read the session cannot answer yet.
  queryClient.setQueryData<MastraDBMessage[]>(
    queryKeys.agentControllerThreadMessages(
      AGENT_CONTROLLER_ID,
      options.sessionId,
      options.sessionId,
      INITIAL_THREAD_MESSAGE_LIMIT,
    ),
    [],
  );
  return session;
}

/** Starts the person's own session from a new-session draft, under the draft's id. */
export function useStartUserSessionFromDraft(): DraftSessionStart {
  const { baseUrl, factorySessionState } = useChatSessionContext();
  const { activeModelId } = useChatModels();
  const { factoryProjectId, draftSessionId } = useSessionHost();
  const queryClient = useQueryClient();
  const projectRepositoryId = factorySessionState?.projectRepositoryId;

  const start = useDraftSessionStart({
    ready: factoryProjectId !== undefined && projectRepositoryId !== undefined,
    createSession: async ({ draftId, prompt }) => {
      if (!factoryProjectId || !projectRepositoryId) throw new Error("the session's repository is not known");
      if (!activeModelId) throw new Error('Session configuration is not ready');
      // Runs in the mutation, so the cache gets the session even when the draft was left before it answered.
      await createCachedUserSession(queryClient, baseUrl, {
        projectId: factoryProjectId,
        projectRepositoryId,
        sessionId: draftId,
        title: prompt,
        // A session someone opens for themselves stays theirs until they share it.
        visibility: 'private',
      });
      return { sessionId: draftId, threadId: draftId };
    },
  });

  return {
    ...start,
    takeFailedStart: () => (draftSessionId ? takeFailedDraftStart(queryClient, draftSessionId) : undefined),
  };
}
