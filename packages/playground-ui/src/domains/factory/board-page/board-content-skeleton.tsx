import { DEFAULT_BOARD_ID } from '@internal/factory-contract';
import { BoardStages } from '../board';
import { BoardContentToolbar } from './board-content-toolbar';
import type { BoardContentSkeletonProps } from './board-content-types';
import { usePhaseSetups } from './use-phase-setups';

/** The board while its first view loads: its toolbar and phases, each phase saying its cards are on their way. */
export function BoardContentSkeleton({ definition, request, host, data, phaseSetup }: BoardContentSkeletonProps) {
  const { setupFor, hoverCard } = usePhaseSetups(definition, data, phaseSetup);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <BoardStages.Skeleton
        layout={request.view.layout}
        toolbar={<BoardContentToolbar definition={definition} request={request} host={host} data={data} />}
        stages={definition.phases.map(phase => ({
          stage: { id: phase.id, label: phase.title },
          phaseKind: definition.id === DEFAULT_BOARD_ID ? undefined : phase.kind,
          setup: setupFor(phase),
        }))}
      />
      {hoverCard}
    </div>
  );
}
