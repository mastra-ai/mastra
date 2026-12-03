import type { SessionSubscriptions } from '@mastra/playground-ui/domains/factory';
import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useChatSessionContext } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/useChatSessionContext';
import { useSessionSubscriptions as useSessionSubscriptionsRead } from '@mastra/react/hooks/factory';

import { useSessionRepository } from './useSessionRepository';

/**
 * The open session's repository and the pull requests its thread follows, for the card panel.
 * The pull requests are read under the session chat binds to (a `?sessionId=` override included),
 * the one a settled run refreshes.
 */
export function useSessionSubscriptions(): SessionSubscriptions {
  const { threadId } = useSessionHost();
  const { sessionId } = useChatSessionContext();
  return useSessionSubscriptionsRead(sessionId || undefined, threadId, useSessionRepository());
}
