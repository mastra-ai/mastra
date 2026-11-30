import type { WorkItem } from '@internal/factory-contract';
import type { InstalledBoardInfo } from '@mastra/client-js';

import { CardPanelStageBar } from './card-panel-stage-bar';
import { useSessionSubscriptions } from './use-session-panel';

/** The stage bar for the card the open session works on, with the pull requests its thread follows. */
export function SessionCardStageBar({
  item,
  sessionItems,
  board,
  factoryProjectId,
  currentUserId,
  openContext,
}: {
  item: WorkItem;
  sessionItems: readonly WorkItem[];
  board: InstalledBoardInfo;
  factoryProjectId: string;
  currentUserId: string | undefined;
  openContext?: string;
}) {
  const { session, links } = useSessionSubscriptions();
  return (
    <CardPanelStageBar
      item={item}
      sessionItems={sessionItems}
      board={board}
      factoryProjectId={factoryProjectId}
      currentUserId={currentUserId}
      repository={session.repository?.slug}
      subscriptions={links.subscriptions}
      openContext={openContext}
    />
  );
}
