import type { WorkItem } from '@internal/factory-contract';
import type { InstalledBoardInfo } from '@mastra/client-js';
import type { ReactNode } from 'react';

import { CardPanelOverview, CardPanelOverviewSkeleton } from '../card-panel/card-overview';
import type { CardPanelRepository } from '../card-panel/card-panel-host';

const NONE: readonly never[] = [];

export interface CardDraftOverviewProps {
  item: WorkItem;
  /** The project's boards; undefined when the host couldn't read them. */
  boards: readonly InstalledBoardInfo[] | undefined;
  /** The repository the draft's session would start in. */
  repository: CardPanelRepository | undefined;
  /** The card's body: `CardPanelDescription`, or its `Skeleton` while the host reads the source. */
  description: ReactNode;
  /** Drawn in place of the phases when the host couldn't read the boards: `<CardPanelBoardsError />`. */
  boardsError?: ReactNode;
}

/** The draft's card panel: the card, and the repository its session would start in. */
export function CardDraftOverview({ item, boards, repository, description, boardsError }: CardDraftOverviewProps) {
  return (
    <CardPanelOverview
      item={item}
      sessionItems={[item]}
      boards={boards}
      repository={repository}
      subscriptions={NONE}
      description={description}
      liveSessions={NONE}
      boardsError={boardsError}
    />
  );
}

/** Shown in the draft's panel while the host reads the card's repository. */
export function CardDraftOverviewSkeleton() {
  return <CardPanelOverviewSkeleton />;
}

CardDraftOverview.Skeleton = CardDraftOverviewSkeleton;
