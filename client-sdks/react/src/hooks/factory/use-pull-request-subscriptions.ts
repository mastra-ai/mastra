import type {
  ChangeRequestProvider,
  FactoryWeb,
  LinkedRepositoryPayload,
  PullRequestSubscription,
} from '@mastra/client-js';
import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import type { UseQueryOptions } from '@tanstack/react-query';
import { useMemo } from 'react';

import { useFactoryWeb } from './context';
import { factoryWebKeys } from './web-keys';

/** The pull or merge requests a session's thread follows. Skipped without a thread. */
export function pullRequestSubscriptionsQueryOptions(
  web: FactoryWeb,
  sessionId: string,
  threadId: string | undefined,
  provider: ChangeRequestProvider,
): UseQueryOptions<
  PullRequestSubscription[],
  Error,
  PullRequestSubscription[],
  ReturnType<typeof factoryWebKeys.pullRequestSubscriptions>
> {
  return queryOptions({
    queryKey: factoryWebKeys.pullRequestSubscriptions(provider, sessionId, threadId),
    queryFn: threadId
      ? ({ signal }) => web.pullRequestSubscriptions({ sessionId, threadId, provider }, { signal })
      : skipToken,
  });
}

/** The pull requests a thread follows, as the card panel shows them. */
export interface ThreadSubscriptions {
  subscriptions: PullRequestSubscription[];
  pending: boolean;
  failed: boolean;
}

/** The repository a session works in, as the host read it. */
export interface SessionRepositoryRead {
  repository: LinkedRepositoryPayload | undefined;
  provider: ChangeRequestProvider;
  loading: boolean;
  failed: boolean;
}

/** The open session's repository and the pull requests its thread follows. */
export interface SessionSubscriptionsRead {
  session: SessionRepositoryRead;
  links: ThreadSubscriptions;
}

const NO_SUBSCRIPTIONS: PullRequestSubscription[] = [];

/** The pull requests a session's thread follows; read only while `enabled`, with a session and thread. */
export function useThreadSubscriptions(
  sessionId: string | undefined,
  threadId: string | undefined,
  provider: ChangeRequestProvider,
  { enabled = true }: { enabled?: boolean } = {},
): ThreadSubscriptions {
  const active = enabled && Boolean(sessionId) && Boolean(threadId);
  const query = useQuery({
    ...pullRequestSubscriptionsQueryOptions(useFactoryWeb(), sessionId ?? '', threadId, provider),
    enabled: active,
  });
  const subscriptions = query.data ?? NO_SUBSCRIPTIONS;
  const pending = active && query.isPending;
  const failed = active && query.isLoadingError;
  return useMemo(() => ({ subscriptions, pending, failed }), [subscriptions, pending, failed]);
}

/**
 * The open session's repository and the pull requests its thread follows, for the card panel's
 * `sessionSubscriptions`. A session with no repository follows none, so nothing is read for it.
 */
export function useSessionSubscriptions(
  sessionId: string | undefined,
  threadId: string | undefined,
  session: SessionRepositoryRead,
): SessionSubscriptionsRead {
  const { repository, provider, loading, failed } = session;
  const links = useThreadSubscriptions(sessionId, threadId, provider, { enabled: repository !== undefined });
  return useMemo(
    () => ({ session: { repository, provider, loading, failed }, links }),
    [repository, provider, loading, failed, links],
  );
}
