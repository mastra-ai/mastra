import type { ChangeRequestProvider, PullRequestSubscription } from '@internal/factory-contract';

import { useSessionHost } from '../session/thread/chat/context/SessionHostContext';
import type { SessionCardState, SessionRepositoryState } from '../session/thread/chat/context/SessionHostContext';
import { useChatSessionContext } from '../session/thread/chat/context/useChatSessionContext';

const NO_SESSION_CARD: SessionCardState = {
  item: undefined,
  sessionItems: [],
  board: undefined,
  boards: undefined,
  loading: false,
  failed: false,
  boardsLoading: false,
  boardsFailed: false,
};
const NO_SESSION_REPOSITORY: SessionRepositoryState = {
  repository: undefined,
  provider: 'github',
  loading: false,
  failed: false,
};
const NO_SUBSCRIPTIONS: PullRequestSubscription[] = [];
const NO_QUERY = { data: undefined, isPending: false, isLoadingError: false };

const noSessionCard = () => NO_SESSION_CARD;
const noSessionRepository = () => NO_SESSION_REPOSITORY;
const noPullRequestSubscriptions = () => NO_QUERY;

/** The card the open thread works on, from the host. None where sessions have no cards. */
export function useHostSessionCard(): SessionCardState {
  const use = useSessionHost().data.useSessionCard ?? noSessionCard;
  return use();
}

/** The repository the open session works in, from the host. */
export function useHostSessionRepository(): SessionRepositoryState {
  const use = useSessionHost().data.useSessionRepository ?? noSessionRepository;
  return use();
}

export function useThreadSubscriptions(
  threadId: string | undefined,
  enabled: boolean,
  provider: ChangeRequestProvider = 'github',
) {
  const { sessionId } = useChatSessionContext();
  const usePullRequestSubscriptions = useSessionHost().data.pullRequestSubscriptions?.use ?? noPullRequestSubscriptions;
  const active = enabled && Boolean(threadId);
  const query = usePullRequestSubscriptions(sessionId, threadId, provider, active);
  return {
    subscriptions: query.data ?? NO_SUBSCRIPTIONS,
    pending: active && query.isPending,
    failed: active && query.isLoadingError,
  };
}

/** The open session's repository and the pull requests its thread follows. */
export function useSessionSubscriptions() {
  const { threadId } = useSessionHost();
  const session = useHostSessionRepository();
  const links = useThreadSubscriptions(threadId, session.repository !== undefined, session.provider);
  return { session, links };
}
