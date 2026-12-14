import { isSameDay } from 'date-fns';
import { useState } from 'react';
import type { KeyboardEvent } from 'react';

import { PhaseIcon, phasePaint } from '../board/board-icons';
import { movesGraph } from './moves-graph-model';
import type { MovesGraphEntry, MovesGraphLabels, MovesGraphPhase } from './moves-graph-model';
import { MovesGraphTooltip } from './moves-graph-tooltip';
import { elapsedLabel } from './session-layout';
import { Hypnogram, HypnogramAxis, HypnogramLaneLabels, HypnogramPlot } from '@/ds/components/Hypnogram';
import type { HypnogramSegment } from '@/ds/components/Hypnogram';
import { Txt } from '@/ds/components/Txt';
import { iconTones } from '@/ds/icons/icon-tones';
import { cn } from '@/lib/utils';
import { formatClock, formatDate } from '@/utils/date-format';

/** The clock today, the date and clock before. */
function clockLabel(time: number, now: number): string {
  return (isSameDay(time, now) ? formatClock(time) : formatDate(time, 'day-time')) ?? '';
}

const defaultLabels: MovesGraphLabels = { elapsed: elapsedLabel, moment: clockLabel };

/** Whether an agent worked a stay, for its tooltip and the slider's readout. None for an end state, where nothing runs. */
function activityLabel(stay: { ended: boolean; working: boolean }): string | undefined {
  if (stay.ended) return undefined;
  return stay.working ? 'Agent working' : 'Parked, no agent';
}

/**
 * A card's phase history as a hypnogram: one lane per phase visited, a block per stay, a band for
 * each move, scrubbable by pointer or keys. Stays in phases where no agent runs are hatched. There's
 * no key or readout beside the chart: the tooltip names the stay under the pointer, how long it
 * lasted and whether an agent worked it.
 */
export function MovesGraph({
  history,
  phases,
  now,
  labels = defaultLabels,
}: {
  history: readonly MovesGraphEntry[];
  phases: readonly MovesGraphPhase[];
  now: number;
  labels?: MovesGraphLabels;
}) {
  const [pointed, setPointed] = useState<number>();
  const [stepped, setStepped] = useState<number>();
  const { lanes, stays, ticks, timeAt } = movesGraph(history, phases, now);
  const describe = (stage: string) => {
    const phase = phases.find(candidate => candidate.id === stage);
    return { name: phase?.name ?? stage, kind: phase?.kind, icon: phase?.icon };
  };
  const points = stays.map((stay, index) => {
    const current = !stay.entry.exitedAt;
    const lasted = labels.elapsed(stay.from, stay.to);
    return {
      status: activityLabel(stay),
      ...stay,
      ...describe(stay.entry.stage),
      index,
      current,
      lasted: current ? `${lasted} so far` : lasted,
      moment: labels.moment(stay.from, now),
    };
  });
  const last = points.length - 1;
  const active = pointed ?? stepped;
  const shown = active === undefined ? undefined : points[active];
  const announced = shown ?? points[last];
  const step = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = active ?? last;
    const next: Partial<Record<string, number>> = {
      ArrowLeft: Math.max(0, at - 1),
      ArrowDown: Math.max(0, at - 1),
      ArrowRight: Math.min(last, at + 1),
      ArrowUp: Math.min(last, at + 1),
      Home: 0,
      End: last,
    };
    const to = next[event.key];
    if (to === undefined) return;
    event.preventDefault();
    setPointed(undefined);
    setStepped(to);
  };

  const segments: HypnogramSegment[] = points.map(point => {
    const paint = phasePaint(point);
    return {
      id: String(point.index),
      lane: point.entry.stage,
      start: point.start,
      end: point.start + point.width,
      className: iconTones[paint.tone],
      style: paint.style,
      fill: point.working ? 'solid' : 'hatched',
      shape: point.ended ? 'point' : 'bar',
      marker: point.current && !point.ended ? (point.working ? 'pulse' : 'open') : undefined,
      broken: point.folded,
    };
  });

  return (
    <div className="flex flex-col gap-1">
      <Hypnogram
        lanes={lanes.map(stage => ({ id: stage }))}
        segments={segments}
        active={shown ? String(shown.index) : undefined}
        className="mx-2"
      >
        <HypnogramLaneLabels>
          {({ id }) => {
            const { name, kind, icon } = describe(id);
            return (
              <span
                className={cn(
                  'flex min-w-0 items-center gap-1.5 [&>:first-child]:size-3.5',
                  shown && shown.entry.stage !== id && 'opacity-60',
                )}
              >
                <PhaseIcon kind={kind} icon={icon} decorative />
                <Txt as="span" variant="caption" tone="muted" truncate className="max-w-24">
                  {name}
                </Txt>
              </span>
            );
          }}
        </HypnogramLaneLabels>
        <HypnogramPlot
          role="slider"
          tabIndex={0}
          aria-label="Moves"
          aria-valuemin={1}
          aria-valuemax={points.length}
          aria-valuenow={(active ?? last) + 1}
          aria-valuetext={
            announced
              ? [announced.name, announced.lasted, `entered ${announced.moment}`, announced.status]
                  .filter(Boolean)
                  .join(', ')
              : undefined
          }
          onKeyDown={step}
          onFocus={() => setStepped(current => current ?? pointed ?? last)}
          onBlur={() => setStepped(undefined)}
          onScrub={segment => setPointed(segment === undefined ? undefined : Number(segment))}
          tooltip={(at, segment) => {
            const clock = clockLabel(Math.min(timeAt(at), now), now);
            const point = segment ? points[Number(segment.id)] : undefined;
            if (!point) return clock;
            return (
              <MovesGraphTooltip
                clock={clock}
                kind={point.kind}
                icon={point.icon}
                name={point.name}
                lasted={point.lasted}
                status={point.status}
                working={point.working}
              />
            );
          }}
        />
        {ticks.length > 0 ? <HypnogramAxis ticks={ticks} /> : null}
      </Hypnogram>
    </div>
  );
}
