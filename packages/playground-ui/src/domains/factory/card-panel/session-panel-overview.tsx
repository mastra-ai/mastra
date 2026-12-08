import type { ChangeRequestProvider, PullRequestSubscription } from '@mastra/client-js';
import type { ReactNode } from 'react';

import { changeRequestsHeading, changeRequestsNoun } from '../card/change-request-state';
import { sessionChangeRequests } from '../card/session-change-requests';
import { SectionLoadError } from '../session/card-overview';
import { overviewSectionClass } from '../session/session-layout';
import { CardPanelOverview, CardPanelOverviewSkeleton } from './card-overview';
import type { CardPanelPullRequestsErrorSlot } from './card-overview';
import type { CardPanelRepository, CardWorkspaceSlot } from './card-panel-host';
import { ChangeRequestList } from './change-request-list';
import { useOpenSessionCard } from './session-card-context';

/** Says the host couldn't read the thread's card: the session panel overview's `cardError`. */
export function SessionPanelCardError() {
  return (
    <section aria-label="Card" className={overviewSectionClass}>
      <SectionLoadError>Couldn't load the card.</SectionLoadError>
    </section>
  );
}

export interface SessionPanelOverviewProps {
  workspace: CardWorkspaceSlot | undefined;
  /** The repository the open session works in. */
  repository: CardPanelRepository | undefined;
  /** The pull requests the open session's thread follows. */
  subscriptions: readonly PullRequestSubscription[];
  /** The card's body, for a thread with a card: `CardPanelDescription`, or its `Skeleton`. */
  description?: ReactNode;
  /** The related cards' sessions the viewer can still open, out of `relatedSessionIds`. */
  liveSessions: readonly string[];
  /** Drawn in place of the card when the host couldn't read it: `<SessionPanelCardError />`. */
  cardError?: ReactNode;
  /** Set when the host couldn't read the change requests: `requests => <CardPanelPullRequestsError {...requests} />`. */
  pullRequestsError?: CardPanelPullRequestsErrorSlot;
  /** Drawn in place of the phases when the host couldn't read the boards: `<CardPanelBoardsError />`. */
  boardsError?: ReactNode;
}

/**
 * The session panel's overview: the card the thread works on (from `SessionCardContext`), else the
 * pull requests it follows. The host draws `SessionPanelOverview.Skeleton` while it reads them.
 */
export function SessionPanelOverview({
  workspace,
  repository,
  subscriptions,
  description,
  liveSessions,
  cardError,
  pullRequestsError,
  boardsError,
}: SessionPanelOverviewProps) {
  const card = useOpenSessionCard();
  const provider: ChangeRequestProvider = repository?.provider === 'gitlab' ? 'gitlab' : 'github';

  if (cardError || !card.item) {
    const requests = sessionChangeRequests({ subscriptions, provider });
    const providers: ChangeRequestProvider[] = repository ? [provider] : [];
    const requestsError = pullRequestsError?.({ noun: changeRequestsNoun(providers), listed: false });
    return (
      <>
        {cardError}
        {workspace?.({ repository: repository && { slug: repository.slug, provider } })}
        {requestsError || requests.length > 0 ? (
          <section aria-label={changeRequestsHeading(providers)} className={overviewSectionClass}>
            {requestsError ?? <ChangeRequestList requests={requests} repository={repository?.slug} complete />}
          </section>
        ) : null}
      </>
    );
  }

  return (
    <CardPanelOverview
      item={card.item}
      sessionItems={card.sessionItems}
      boards={card.boards}
      repository={repository}
      subscriptions={subscriptions}
      description={description}
      liveSessions={liveSessions}
      pullRequestsError={pullRequestsError}
      boardsError={boardsError}
      workspace={workspace}
    />
  );
}

SessionPanelOverview.Skeleton = CardPanelOverviewSkeleton;
SessionPanelOverview.CardError = SessionPanelCardError;
