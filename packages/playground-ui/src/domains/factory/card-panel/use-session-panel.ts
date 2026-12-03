import type { ChangeRequestProvider, LinkedRepositoryPayload, PullRequestSubscription } from '@mastra/client-js';
import { useContext } from 'react';

import { CardPanelHostContext } from './card-panel-host';

/** The repository the open session works in, as the host read it. */
export interface SessionRepositoryState {
  repository: LinkedRepositoryPayload | undefined;
  provider: ChangeRequestProvider;
  loading: boolean;
  failed: boolean;
}

/** The pull requests the open thread follows, as the host read them. */
export interface ThreadSubscriptionsState {
  subscriptions: PullRequestSubscription[];
  pending: boolean;
  failed: boolean;
}

/** The open session's repository and the pull requests its thread follows. */
export interface SessionSubscriptions {
  session: SessionRepositoryState;
  links: ThreadSubscriptionsState;
}

const NO_SESSION_SUBSCRIPTIONS: SessionSubscriptions = {
  session: { repository: undefined, provider: 'github', loading: false, failed: false },
  links: { subscriptions: [], pending: false, failed: false },
};

/** The open session's repository and the pull requests its thread follows, from the card panel's host. */
export function useSessionSubscriptions(): SessionSubscriptions {
  return useContext(CardPanelHostContext)?.sessionSubscriptions ?? NO_SESSION_SUBSCRIPTIONS;
}
