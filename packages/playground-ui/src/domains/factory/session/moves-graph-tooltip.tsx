import { BoardStageIcon, stageColorClass } from '../board/board-icons';
import type { BoardPhaseKind } from '../board/board-icons';
import { HypnogramLegendItem } from '@/ds/components/Hypnogram';
import { Txt } from '@/ds/components/Txt';

/**
 * What the moves graph shows over a stay: the time under the pointer, the phase, how long the card
 * stayed, and whether an agent worked it, with a swatch drawn like the stay's bar.
 */
export function MovesGraphTooltip({
  clock,
  stage,
  kind,
  name,
  lasted,
  working,
}: {
  clock: string;
  stage: string;
  kind?: BoardPhaseKind;
  name: string;
  lasted: string;
  /** Whether an agent ran there. Left out for an end state, where nothing runs. */
  working?: boolean;
}) {
  return (
    <div className="flex min-w-36 flex-col gap-1">
      <Txt as="span" variant="caption" tone="faint">
        {clock}
      </Txt>
      <span className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1.5 [&>svg]:size-icon-sm">
          <BoardStageIcon stage={stage} kind={kind} decorative />
          <Txt as="span" variant="caption" tone="ink">
            {name}
          </Txt>
        </span>
        <Txt as="span" variant="caption" tone="muted">
          {lasted}
        </Txt>
      </span>
      {working === undefined ? null : (
        <HypnogramLegendItem fill={working ? 'solid' : 'hatched'} className={stageColorClass(stage, kind)}>
          {working ? 'Agent working' : 'Parked, no agent'}
        </HypnogramLegendItem>
      )}
    </div>
  );
}
