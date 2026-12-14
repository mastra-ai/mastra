import { PhaseIcon, phaseAppearance, phaseColorClass } from '../board/board-icons';
import type { PhaseLook } from '../board/board-icons';
import { HypnogramLegendItem } from '@/ds/components/Hypnogram';
import { Txt } from '@/ds/components/Txt';

/**
 * What the moves graph shows over a stay: the time under the pointer, the phase, how long the card
 * stayed, and whether an agent worked it, with a swatch drawn like the stay's bar.
 */
export function MovesGraphTooltip({
  clock,
  kind,
  icon,
  name,
  lasted,
  status,
  working,
}: PhaseLook & {
  clock: string;
  name: string;
  lasted: string;
  /** Whether an agent worked the stay, in words. Left out for an end state, where nothing runs. */
  status?: string;
  /** Draws the status swatch solid, like a working stay's bar, or hatched. */
  working: boolean;
}) {
  return (
    <div className="flex min-w-36 flex-col gap-1">
      <Txt as="span" variant="caption" tone="faint">
        {clock}
      </Txt>
      <span className="flex items-center justify-between gap-3">
        <span className="flex min-w-0 items-center gap-1.5 [&>svg]:size-icon-sm">
          <PhaseIcon kind={kind} icon={icon} decorative />
          <Txt as="span" variant="caption" tone="ink">
            {name}
          </Txt>
        </span>
        <Txt as="span" variant="caption" tone="muted">
          {lasted}
        </Txt>
      </span>
      {status ? (
        <HypnogramLegendItem
          fill={working ? 'solid' : 'hatched'}
          className={phaseColorClass(phaseAppearance({ kind, icon }))}
        >
          {status}
        </HypnogramLegendItem>
      ) : null}
    </div>
  );
}
