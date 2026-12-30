import { pullRequestSubscriptionsQueryOptions, useFactoryWeb } from '@mastra/react/hooks/factory';
import { useQueries } from '@tanstack/react-query';

import type {
  ChangeRequestProvider,
  PullRequestSubscription,
} from '../ui/domains/factory/services/githubSubscriptions';

export interface SessionPullRequestTarget {
  sessionId: string;
  threadId: string;
  provider: ChangeRequestProvider;
}

export function useSessionPullRequestSubscriptions({
  targets,
  enabled,
}: {
  targets: readonly SessionPullRequestTarget[];
  enabled: boolean;
}): Record<string, readonly PullRequestSubscription[] | undefined> {
  const web = useFactoryWeb();
  const queries = useQueries({
    // The session page reads the same key, so a session open in both asks once.
    queries: targets.map(target => ({
      ...pullRequestSubscriptionsQueryOptions(web, target.sessionId, target.threadId, target.provider),
      enabled,
      // The feed provider refreshes this. A hidden tab holds no stream, so refresh on return.
      refetchOnWindowFocus: true,
    })),
  });

  return Object.fromEntries(
    targets.map((target, index) => [target.sessionId, enabled ? queries[index]?.data : undefined]),
  );
}
