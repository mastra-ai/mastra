import {
  CardPanelBoardsError,
  CardPanelPullRequestsError,
  SessionPanelOverview,
  relatedSessionIds,
} from '@mastra/playground-ui/domains/factory';
import type { CardWorkspaceSlot } from '@mastra/playground-ui/domains/factory';
import type { SessionCard, SessionSubscriptionsRead } from '@mastra/react/hooks/factory';

import { WorkspaceSectionSkeleton } from '../../workspace-viewer/components/WorkspaceSection';
import { useLiveSessions } from '../hooks/useLiveSessions';
import { CardPanelSourceDescription } from './CardPanelSourceDescription';

const NO_SESSIONS: readonly string[] = [];

/** The session panel's body: reads which related cards' sessions are live, then draws the overview, its skeleton or its errors. */
export function SessionRoutePanelOverview({
  factoryId,
  card,
  subscriptions: { session, links },
  workspace,
}: {
  factoryId: string;
  card: SessionCard;
  subscriptions: SessionSubscriptionsRead;
  workspace: CardWorkspaceSlot | undefined;
}) {
  const liveSessions = useLiveSessions(card.item ? relatedSessionIds(card.item, card.sessionItems) : NO_SESSIONS);

  // All at once: a section arriving late would push down the ones under it.
  if (card.loading || session.loading || links.pending || (card.item && card.boardsLoading)) {
    return <SessionPanelOverview.Skeleton workspace={workspace ? <WorkspaceSectionSkeleton /> : null} />;
  }

  return (
    <SessionPanelOverview
      workspace={workspace}
      repository={session.repository}
      subscriptions={links.subscriptions}
      description={
        card.item ? (
          <CardPanelSourceDescription
            factoryId={factoryId}
            item={card.item}
            repository={session.repository}
            repositoryFailed={session.failed}
          />
        ) : undefined
      }
      liveSessions={liveSessions}
      cardError={card.failed ? <SessionPanelOverview.CardError /> : undefined}
      pullRequestsError={
        session.failed || links.failed ? requests => <CardPanelPullRequestsError {...requests} /> : undefined
      }
      boardsError={card.boardsFailed ? <CardPanelBoardsError /> : undefined}
    />
  );
}
