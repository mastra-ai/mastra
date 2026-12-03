import type { WorkItem } from '@internal/factory-contract';
import type { InstalledBoardInfo } from '@mastra/client-js';

import { CardPanelOverview, CardPanelOverviewSkeleton } from '../card-panel/card-overview';
import { useCardPanelHost } from '../card-panel/card-panel-host';
import type { CardRepositoryState } from '../card-panel/card-panel-host';

const NO_CARD_REPOSITORY: CardRepositoryState = { repository: undefined, loading: false, failed: false };
const noCardRepository = () => NO_CARD_REPOSITORY;

/** The draft's card panel: the card, and the repository its session would start in. */
export function CardDraftOverview({
  item,
  boards,
  boardsFailed,
}: {
  item: WorkItem;
  boards: readonly InstalledBoardInfo[] | undefined;
  boardsFailed: boolean;
}) {
  const useCardRepository = useCardPanelHost().useCardRepository ?? noCardRepository;
  const { repository, loading, failed } = useCardRepository(item);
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
