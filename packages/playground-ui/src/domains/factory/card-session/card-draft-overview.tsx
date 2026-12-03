import type { WorkItem } from '@internal/factory-contract';
import type { InstalledBoardInfo } from '@mastra/client-js';

import { CardPanelOverview, CardPanelOverviewSkeleton } from '../card-panel/card-overview';
import type { CardPanelRepository } from '../card-panel/card-panel-host';

export interface CardDraftOverviewProps {
  item: WorkItem;
  /** The project's boards, or the error reading them; the panel then says phases aren't shown. */
  boards: readonly InstalledBoardInfo[] | Error;
  /** The repository the draft's session would start in, or the error reading it. */
  repository: CardPanelRepository | Error | undefined;
}

/** The draft's card panel: the card, and the repository its session would start in. */
export function CardDraftOverview({ item, boards, repository }: CardDraftOverviewProps) {
  return (
    <CardPanelOverview
      item={item}
      sessionItems={[item]}
      boards={boards instanceof Error ? undefined : boards}
      boardsFailed={boards instanceof Error}
      repository={repository instanceof Error ? undefined : repository}
      repositoryFailed={repository instanceof Error}
      subscriptions={[]}
      pullRequestsFailed={false}
    />
  );
}

/** Shown in the draft's panel while the host reads the card's repository. */
function CardDraftOverviewSkeleton() {
  return <CardPanelOverviewSkeleton />;
}

CardDraftOverview.Skeleton = CardDraftOverviewSkeleton;
