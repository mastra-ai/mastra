import type { ChangeRequestProvider, PullRequestSubscription } from '@internal/factory-contract';
import type { SessionSubscriptions, ThreadSubscriptionsState } from '@mastra/playground-ui/domains/factory';
import {
  useRouteSessionId,
  useSessionHost,
} from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { useApiConfig } from '../../../../api/config';
import { pullRequestSubscriptionsQuery } from '../services/githubSubscriptions';
import { useSessionRepository } from './useSessionRepository';

const NO_SUBSCRIPTIONS: PullRequestSubscription[] = [];

/** The pull requests a session's thread follows. */
export function useThreadSubscriptions(
  sessionId: string | undefined,
  threadId: string | undefined,
  enabled: boolean,
  provider: ChangeRequestProvider = 'github',
): ThreadSubscriptionsState {
  const { baseUrl } = useApiConfig();
  const active = enabled && Boolean(sessionId) && Boolean(threadId);
  const query = useQuery(pullRequestSubscriptionsQuery(baseUrl, sessionId ?? '', threadId, provider, active));
  const subscriptions = query.data ?? NO_SUBSCRIPTIONS;
  const pending = active && query.isPending;
  const failed = active && query.isLoadingError;
  return useMemo(() => ({ subscriptions, pending, failed }), [subscriptions, pending, failed]);
}

/** The open session's repository and the pull requests its thread follows, for the card panel. */
export function useSessionSubscriptions(): SessionSubscriptions {
  const { threadId } = useSessionHost();
  const sessionId = useRouteSessionId();
  const { repository, provider, loading, failed } = useSessionRepository();
  const links = useThreadSubscriptions(sessionId, threadId, repository !== undefined, provider);
  return useMemo(
    () => ({ session: { repository, provider, loading, failed }, links }),
    [repository, provider, loading, failed, links],
  );
}
