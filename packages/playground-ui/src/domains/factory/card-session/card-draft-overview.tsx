import type { WorkItem } from '@internal/factory-contract';
import type { InstalledBoardInfo } from '@mastra/client-js';

import { CardPanelOverview, CardPanelOverviewSkeleton } from '../card-panel/card-overview';
import type { CardRepositoryState } from '../card-panel/card-panel-host';

/** The draft's card panel: the card, and the repository its session would start in. */
export function CardDraftOverview({
  item,
  boards,
  boardsFailed,
  repository: { repository, loading, failed },
}: {
  item: WorkItem;
  boards: readonly InstalledBoardInfo[] | undefined;
  boardsFailed: boolean;
  repository: CardRepositoryState;
}) {
  if (loading) return <CardPanelOverviewSkeleton />;

  return (
    <CardPanelOverview
      item={item}
      sessionItems={[item]}
      boards={boards}
      boardsFailed={boardsFailed}
      repository={repository}
      repositoryFailed={failed}
      subscriptions={[]}
      pullRequestsFailed={false}
    />
  );
}
