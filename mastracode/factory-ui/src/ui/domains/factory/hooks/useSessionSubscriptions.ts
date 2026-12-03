import type { SessionSubscriptions } from '@mastra/playground-ui/domains/factory';
import {
  useRouteSessionId,
  useSessionHost,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useSessionSubscriptions as useSessionSubscriptionsRead } from '@mastra/react/hooks/factory';

import { useSessionRepository } from './useSessionRepository';

/** The open session's repository and the pull requests its thread follows, for the card panel. */
export function useSessionSubscriptions(): SessionSubscriptions {
  const { threadId } = useSessionHost();
  return useSessionSubscriptionsRead(useRouteSessionId(), threadId, useSessionRepository());
}
