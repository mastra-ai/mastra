import type { WorkItem } from '@internal/factory-contract';
import { SessionCardStageBar } from '@mastra/playground-ui/domains/factory';

import type { InstalledBoardInfo } from '../../../../api/types';
import { useFactoryAuth } from '../../../../hooks/useFactoryAuth';
import type { FactoryProject } from '../../workspaces/services/github';

export function CardStageBar({
  item,
  sessionItems,
  board,
  factory,
  openContext,
}: {
  item: WorkItem;
  sessionItems: readonly WorkItem[];
  board: InstalledBoardInfo;
  factory: FactoryProject;
  openContext?: string;
}) {
  const currentUserId = useFactoryAuth().data?.user?.userId;
  return (
    <SessionCardStageBar
      item={item}
      sessionItems={sessionItems}
      board={board}
      factoryProjectId={factory.id}
      currentUserId={currentUserId}
      openContext={openContext}
    />
  );
}
