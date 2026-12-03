import {
  useRouteSessionId,
  useSessionHost,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useSessionSubscriptions as useSessionSubscriptionsRead } from '@mastra/react/hooks/factory';
import type { SessionSubscriptionsRead } from '@mastra/react/hooks/factory';

import { useSessionRepository } from './useSessionRepository';

/** The open session's repository and the pull requests its thread follows, for the card panel. */
export function useSessionSubscriptions(): SessionSubscriptionsRead {
  const { threadId } = useSessionHost();
  return useSessionSubscriptionsRead(useRouteSessionId(), threadId, useSessionRepository());
}
