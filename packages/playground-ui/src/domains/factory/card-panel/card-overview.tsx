import type { InstalledBoardInfo, WorkItem } from '@mastra/client-js';
import type { ReactNode } from 'react';

import type { PullRequestSubscription } from '../index';
import {
  CardOverview as SharedCardOverview,
  OverviewSkeleton as SharedOverviewSkeleton,
  boardOf,
  changeRequestsNoun,
  ownChangeRequest,
  sessionChangeRequests,
  relatedWorkItemIndex,
  genericExternalWorkItemUrl,
  SectionLoadError,
} from '../index';

import { CardPanelMovesGraph } from './card-moves-graph';
import { useCardPanelHost } from './card-panel-host';
import type { CardPanelRepository, CardWorkspaceSlot } from './card-panel-host';
import { CardPanelSourceRow } from './card-source-row';
import { ChangeRequestBadge } from './change-request-badge';
import { ChangeRequestLink } from './change-request-link';
import { ChangeRequestList } from './change-request-list';
import { RelatedCards } from './related-cards';
import { toMinute } from './stage-stays';
import { useClock } from '@/hooks/use-clock';

/** Shown while the host reads the card panel; `workspace` holds the place of the session's workspace section. */
export function CardPanelOverviewSkeleton({ workspace = null }: { workspace?: ReactNode }) {
  return <SharedOverviewSkeleton workspace={workspace} />;
}

/** The change requests a panel lists, as the error saying they couldn't be read names them. */
export interface CardPanelPullRequests {
  /** "pull requests", "merge requests" or "change requests". */
  noun: string;
  /** Whether the panel still lists some, from the card itself. */
  listed: boolean;
}

/** Draws the error for change requests the host couldn't read, given what the panel lists. */
export type CardPanelPullRequestsErrorSlot = (requests: CardPanelPullRequests) => ReactNode;

/** Says the host couldn't read the session's change requests: the overview's `pullRequestsError`. */
export function CardPanelPullRequestsError({ noun, listed }: CardPanelPullRequests) {
  return (
    <SectionLoadError>
      {listed ? `Couldn't load the session's ${noun}, so this list may be out of date.` : `Couldn't load ${noun}.`}
    </SectionLoadError>
  );
}

/** Says the host couldn't read the boards: the overview's `boardsError`. */
export function CardPanelBoardsError() {
  return <SectionLoadError>Couldn't load the board, so phases aren't shown.</SectionLoadError>;
}

export interface CardPanelOverviewProps {
  item: WorkItem;
  sessionItems: readonly WorkItem[];
  boards: readonly InstalledBoardInfo[] | undefined;
  repository: CardPanelRepository | undefined;
  subscriptions: readonly PullRequestSubscription[];
  /** The card's body: `CardPanelDescription`, or its `Skeleton` while the host reads the source. */
  description: ReactNode;
  /** The related cards' sessions the viewer can still open, out of `relatedSessionIds(item, sessionItems)`. */
  liveSessions: readonly string[];
  /** Set when the host couldn't read the change requests: `requests => <CardPanelPullRequestsError {...requests} />`. */
  pullRequestsError?: CardPanelPullRequestsErrorSlot;
  /** Drawn in place of the phases when the host couldn't read the boards: `<CardPanelBoardsError />`. */
  boardsError?: ReactNode;
  workspace?: CardWorkspaceSlot;
}

export function CardPanelOverview({
  item,
  sessionItems,
  boards,
  repository,
  subscriptions,
  description,
  liveSessions,
  pullRequestsError,
  boardsError,
  workspace,
}: CardPanelOverviewProps) {
  const host = useCardPanelHost();
  const now = useClock(toMinute);
  const provider = repository?.provider === 'gitlab' ? 'gitlab' : 'github';
  const related = relatedWorkItemIndex(sessionItems)(item);
  const ownRequest = ownChangeRequest(item, repository?.slug, subscriptions);
  const sourceUrl = genericExternalWorkItemUrl(item);
  const requests = sessionChangeRequests({
    item,
    subscriptions,
    provider,
    shownElsewhere: [sourceUrl, ownRequest?.url],
  });
  const requestsError = pullRequestsError?.({
    noun: changeRequestsNoun(repository ? [provider] : requests.map(request => request.provider)),
    listed: requests.length > 0,
  });
  const moved = item.stageHistory.some(entry => entry.exitedAt);
  const showsPhases = related.length > 0 || moved;

  return (
    <SharedCardOverview
      reference={
        !workspace && ownRequest ? (
          <ChangeRequestLink request={ownRequest} sessionRepository={repository?.slug} label="reference" />
        ) : null
      }
      source={<CardPanelSourceRow item={item} url={sourceUrl} repository={repository?.slug} />}
      description={description}
      automation={host.cardRunState?.(item, boards)}
      workspace={workspace?.({
        repository: repository && { slug: repository.slug, provider },
        changeRequest: ownRequest && {
          badge: <ChangeRequestBadge request={ownRequest} sessionRepository={repository?.slug} />,
          status: ownRequest.status,
        },
      })}
      activity={
        requestsError || requests.length > 0 || showsPhases ? (
          <>
            <ChangeRequestList requests={requests} repository={repository?.slug} complete={!requestsError} />
            {requestsError}
            <RelatedCards
              related={related}
              boards={boards}
              repository={repository?.slug}
              liveSessions={liveSessions}
              subscriptions={subscriptions}
            />
            {boardsError && showsPhases ? (
              boardsError
            ) : moved ? (
              <CardPanelMovesGraph history={item.stageHistory} board={boardOf(boards, item)} now={now} />
            ) : null}
          </>
        ) : null
      }
    />
  );
}
