import { DEFAULT_BOARD_ID } from '@internal/factory-contract';
import type { InstalledBoardInfo } from '@mastra/client-js';
import type { BoardLayout } from '../board';
import { BoardStages, BoardToolbarSkeleton } from '../board';

/** The board while its first view loads: its phases, each saying its cards are on their way. */
export function BoardContentSkeleton({ definition, layout }: { definition: InstalledBoardInfo; layout: BoardLayout }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <BoardStages.Skeleton
        layout={layout}
        toolbar={<BoardToolbarSkeleton />}
        stages={definition.phases.map(phase => ({
          stage: { id: phase.id, label: phase.title },
          phaseKind: definition.id === DEFAULT_BOARD_ID ? undefined : phase.kind,
        }))}
      />
    </div>
  );
}
