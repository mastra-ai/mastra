import { differenceInCalendarDays, format, isSameDay } from 'date-fns';
import { useState } from 'react';
import type { KeyboardEvent } from 'react';

import { PhaseIcon, phaseAppearance, phaseColorClass } from '../board/board-icons';
import { movesGraph } from './moves-graph-model';
import type { MovesGraphEntry, MovesGraphLabels, MovesGraphPhase } from './moves-graph-model';
import { elapsedLabel } from './session-layout';
import { PanelHeading } from './session-panel';
import {
  Hypnogram,
  HypnogramAxis,
  HypnogramLaneLabels,
  HypnogramLegend,
  HypnogramLegendItem,
  HypnogramPlot,
} from '@/ds/components/Hypnogram';
import type { HypnogramSegment } from '@/ds/components/Hypnogram';
import { Txt } from '@/ds/components/Txt';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';
import { formatClock, formatDate } from '@/utils/date-format';

function timeLabel(time: number, now: number, withClock: boolean): string {
  const days = differenceInCalendarDays(now, time);
  if (days === 0) return format(time, 'HH:mm');
  if (days < 7) return format(time, withClock ? 'EEE HH:mm' : 'EEE');
  return format(time, withClock ? 'MMM d, HH:mm' : 'MMM d');
}

const defaultLabels: MovesGraphLabels = {
  elapsed: elapsedLabel,
  moment: (time, now) => timeLabel(time, now, true),
  start: (time, now) => timeLabel(time, now, false),
};

/**
 * A card's phase history as a hypnogram: one lane per phase visited, a block per stay, a band for
 * each move, scrubbable by pointer or keys. Stays in phases where no agent runs are hatched.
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
      ...stay,
      ...describe(stay.entry.stage),
      index,
      current,
      lasted: current ? `${lasted} so far` : lasted,
      moment: labels.moment(stay.from, now),
    };
  });
  const moved = points.filter(point => !point.current).length;
  const last = points.length - 1;
  const active = pointed ?? stepped;
  const shown = active === undefined ? undefined : points[active];
  const announced = shown ?? points[last];
  const first = points[0];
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

  const working = points.some(point => point.working && !point.ended);
  const parked = points.some(point => !point.working && !point.ended);
  const segments: HypnogramSegment[] = points.map(point => ({
    id: String(point.index),
    lane: point.entry.stage,
    start: point.start,
    end: point.start + point.width,
    className: phaseColorClass(phaseAppearance(point)),
    fill: point.working ? 'solid' : 'hatched',
    shape: point.ended ? 'point' : 'bar',
    marker: point.current && !point.ended ? (point.working ? 'pulse' : 'open') : undefined,
    broken: point.folded,
  }));

  return (
    <div className="flex flex-col gap-1">
      <div className="flex min-w-0 items-center justify-between gap-3 pr-2">
        <PanelHeading detail={moved}>Moves</PanelHeading>
        <div aria-hidden className="flex min-w-0 items-center gap-1.5 [&>svg]:size-icon-sm">
          {shown ? (
            <>
              <PhaseIcon kind={shown.kind} icon={shown.icon} decorative />
              <Txt as="span" variant="caption" tone="ink" className="min-w-0 truncate">
                {shown.name}
              </Txt>
              <Txt as="span" variant="caption" tone="muted" className="shrink-0">
                {shown.lasted}
              </Txt>
              <Txt as="span" variant="caption" tone="faint" className="shrink-0">
                {shown.moment}
              </Txt>
            </>
          ) : first ? (
            <Txt as="span" variant="caption" tone="faint" className="shrink-0">
              Since {labels.start(first.from, now)}
            </Txt>
          ) : null}
        </div>
      </div>
      <Hypnogram
        lanes={lanes.map(stage => ({ id: stage }))}
        segments={segments}
        active={shown ? String(shown.index) : undefined}
        className="px-2"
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
                <Txt as="span" variant="caption" tone="muted" className="max-w-24 truncate">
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
          aria-valuetext={announced ? `${announced.name}, ${announced.lasted}, entered ${announced.moment}` : undefined}
          onKeyDown={step}
          onFocus={() => setStepped(current => current ?? pointed ?? last)}
          onBlur={() => setStepped(undefined)}
          onScrub={segment => setPointed(segment === undefined ? undefined : Number(segment))}
          tooltip={at => {
            const time = Math.min(timeAt(at), now);
            return isSameDay(time, now) ? formatClock(time) : formatDate(time, 'day-time');
          }}
          className={focusRing}
        />
        {ticks.length > 0 ? <HypnogramAxis ticks={ticks} /> : null}
        {parked ? (
          <HypnogramLegend>
            {working ? (
              <HypnogramLegendItem className="text-muted-foreground">Agent working</HypnogramLegendItem>
            ) : null}
            <HypnogramLegendItem fill="hatched" className="text-muted-foreground">
              Parked, no agent
            </HypnogramLegendItem>
          </HypnogramLegend>
        ) : null}
      </Hypnogram>
    </div>
  );
}
