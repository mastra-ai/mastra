import type { MastraDBMessage } from '@mastra/core/agent-controller';
import { sessionWorkItemsQueryOptions, useFactory } from '@mastra/react/hooks/factory';
import { useQueryClient } from '@tanstack/react-query';

import { INITIAL_THREAD_MESSAGE_LIMIT, queryKeys } from '../../../../api/keys';
import type { WorkItemSessionRepository } from '../../../../api/types';
import { addCachedSession, invalidateSessionQueries } from '../../../../hooks/useWorkspaces';
import type { CardDraftStart } from '@mastra/playground-ui/domains/factory/card-session';
import { useDraftSessionStart } from '@mastra/playground-ui/domains/factory/session/thread/chat/hooks/useDraftSessionStart';
import type { DraftSessionStartOptions } from '@mastra/playground-ui/domains/factory/session/thread/chat/hooks/useDraftSessionStart';
import { useChatModels } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatModels';
import { useChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatSessionContext';
import { AGENT_CONTROLLER_ID } from '../../chat/services/constants';
import type { FactoryProject } from '../../workspaces/services/github';
import { createUserSession, getUserSession } from '../../workspaces/services/user-sessions';
import { itemSessionSpec } from '@mastra/playground-ui/domains/factory';
import { startFactoryRun } from '../services/workItems';
import type { WorkItem } from '@internal/factory-contract';

/**
 * Creates without a session id, so the server reuses the person's session on the card's branch, e.g.
 * one whose start failed. The run start records the session on the card, so nothing else binds it.
 */
export function useStartCardSessionFromDraft(
  factory: FactoryProject | undefined,
  item: WorkItem | undefined,
  sessionRepository: WorkItemSessionRepository | undefined,
): CardDraftStart {
  const { baseUrl } = useChatSessionContext();
  const { activeModelId } = useChatModels();
  const queryClient = useQueryClient();
  const factoryClient = useFactory(factory?.id);
  const repository = sessionRepository?.status === 'resolved' ? sessionRepository : undefined;

  const createSession: DraftSessionStartOptions['createSession'] = async ({ created }) => {
    if (!factory || !repository) throw new Error("the card's repository is not known");
    if (!item) throw new Error('the card is not loaded yet');
    if (!activeModelId) throw new Error('Session configuration is not ready');
    const metadata = item.workItem ? {} : (item.metadata ?? {});
    const { branch, threadTitle } = itemSessionSpec(item);
    let sessionId: string;
    try {
      ({ sessionId } = await createUserSession(baseUrl, repository.projectRepositoryId, { branch }));
      created({ sessionId, threadId: sessionId });
      await startFactoryRun(baseUrl, factory.id, {
        sessionId,
        threadTitle,
        kickoffKey: crypto.randomUUID(),
        workItem: {
          id: item.id,
          role: 'chat',
          input: { source: item.source, sourceKey: item.sourceKey, title: item.title, url: null, metadata },
        },
      });
    } finally {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workItems(factory.id) });
    }
    // The thread opens on the card the run start recorded: its page reads the session's cards from the cache.
    const [session] = await Promise.all([
      getUserSession(baseUrl, sessionId),
      queryClient.prefetchQuery(sessionWorkItemsQueryOptions(factoryClient, sessionId)),
    ]);
    queryClient.setQueryData(queryKeys.userSession(sessionId), session);
    addCachedSession(queryClient, factory.id, session);
    void invalidateSessionQueries(queryClient, factory.id);
    // A session that never got a message has no history, so its thread opens on an empty transcript.
    queryClient.setQueryData<MastraDBMessage[]>(
      queryKeys.agentControllerThreadMessages(AGENT_CONTROLLER_ID, sessionId, sessionId, INITIAL_THREAD_MESSAGE_LIMIT),
      [],
    );
    return { sessionId, threadId: sessionId };
  };

  return useDraftSessionStart({
    ready: factory !== undefined && repository !== undefined && item !== undefined,
    card: item && { item },
    createSession,
  });
}
