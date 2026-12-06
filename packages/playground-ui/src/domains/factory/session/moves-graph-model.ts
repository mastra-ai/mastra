import { addDays, differenceInCalendarDays, startOfDay } from 'date-fns';

import type { BoardPhaseKind } from '../board/board-icons';
import { formatClock, formatShortDate } from '@/utils/date-format';

export interface MovesGraphEntry {
  stage: string;
  enteredAt: string;
  exitedAt?: string | null;
}

export interface MovesGraphPhase {
  id: string;
  name: string;
  /** Icon kind; leave unset where the board draws its own stage art. */
  kind?: BoardPhaseKind;
  /** Stays in a working phase draw solid; others draw hatched: the card waits there, no agent runs. */
  working?: boolean;
  /** An end state: a card resting there marks a moment, not a stretch of time. */
  terminal?: boolean;
}

export interface MovesGraphStay<E extends MovesGraphEntry = MovesGraphEntry> {
  entry: E;
  from: number;
  to: number;
  lane: number;
  working: boolean;
  /** The card has come to rest in an end state: drawn as a moment, not a stretch of time. */
  ended: boolean;
  /** A long wait drawn shorter than it lasted, so the rest of the history stays readable. */
  folded: boolean;
  start: number;
  width: number;
}

export interface MovesGraphTick {
  at: number;
  label: string;
}

/** How the graph words times and lengths; hosts pass their own to match the rest of their UI. */
export interface MovesGraphLabels {
  /** A stay's length: `<1m`, `20m`, `2h 5m`. */
  elapsed: (from: number, to: number) => string;
  /** The moment a stay began, with the clock. */
  moment: (time: number, now: number) => string;
  /** When the first stay began, after "Since". */
  start: (time: number, now: number) => string;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CLOCK_STEPS = [5, 10, 15, 30, 60, 120, 180, 360, 720].map(minutes => minutes * MINUTE);
const DAY_STEPS = [1, 2, 7, 14, 30];
const MAX_TICKS = 4;
/** A wait folds once it is this many times longer than everything else together... */
const FOLD_RATIO = 4;
/** ...and then takes this share of the width. */
const FOLD_SHARE = 0.2;

/** Round clock times (or days) across the span, at most `MAX_TICKS`, none inside the folded wait. */
function ticks(
  start: number,
  end: number,
  shown: number,
  position: (time: number) => number,
  folded: { from: number; to: number } | undefined,
  now: number,
): MovesGraphTick[] {
  if (end <= start) return [];
  const clockStep = CLOCK_STEPS.find(step => shown / step <= MAX_TICKS);
  const times: number[] = [];
  if (clockStep) {
    // Round on the local clock, so ticks land on 14:00 and 14:30 wherever the viewer is.
    const offset = new Date(start).getTimezoneOffset() * MINUTE;
    for (let time = Math.ceil((start - offset) / clockStep) * clockStep + offset; time <= end; time += clockStep) {
      times.push(time);
    }
  } else {
    const days = DAY_STEPS.find(step => shown / (step * DAY) <= MAX_TICKS) ?? 30;
    for (let day = addDays(startOfDay(start), 1); day.getTime() <= end; day = addDays(day, days)) {
      times.push(day.getTime());
    }
  }
  const label = (time: number) =>
    (clockStep
      ? formatClock(time)
      : differenceInCalendarDays(now, time) < 7
        ? new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(time)
        : formatShortDate(time, { now })) ?? '';
  return times
    .filter(time => !folded || time <= folded.from || time >= folded.to)
    .map(time => ({ at: position(time), label: label(time) }));
}

/**
 * Lays out a card's stays: one lane per phase visited, in board order, each stay sized by how
 * long it lasted, with round times under them. A card resting in an end state ends the graph
 * where it got there, and a wait far longer than the rest of the history is drawn shorter.
 */
export function movesGraph<E extends MovesGraphEntry>(
  history: readonly E[],
  phases: readonly MovesGraphPhase[],
  now: number,
): {
  lanes: string[];
  stays: MovesGraphStay<E>[];
  ticks: MovesGraphTick[];
  /** The time at a point across the graph, from 0 to 1: the way back from a stay's `start`. */
  timeAt: (at: number) => number;
} {
  const visited = [...new Set(history.map(entry => entry.stage))];
  const phaseOf = (stage: string) => phases.find(phase => phase.id === stage);
  const order = (stage: string) => {
    const index = phases.findIndex(phase => phase.id === stage);
    return index === -1 ? phases.length + visited.indexOf(stage) : index;
  };
  const lanes = visited.toSorted((a, b) => order(a) - order(b));
  const stays = history
    .map(entry => {
      const from = Date.parse(entry.enteredAt);
      const phase = phaseOf(entry.stage);
      const ended = !entry.exitedAt && (phase?.terminal ?? false);
      // A card resting in an end state marks a moment, not a stretch of time.
      const to = ended ? from : Math.max(from, entry.exitedAt ? Date.parse(entry.exitedAt) : now);
      return { entry, from, to, ended, working: phase?.working ?? false };
    })
    .toSorted((a, b) => a.from - b.from);
  const start = stays[0]?.from ?? now;
  const end = Math.max(start, ...stays.map(stay => stay.to));
  const length = end - start;
  const longest = stays.find(
    stay =>
      stay.entry.exitedAt &&
      !stay.working &&
      !phaseOf(stay.entry.stage)?.terminal &&
      stay.to - stay.from > FOLD_RATIO * (length - (stay.to - stay.from)),
  );
  const rest = longest ? length - (longest.to - longest.from) : 0;
  const folded = longest && rest > 0 ? { from: longest.from, to: longest.to } : undefined;
  const foldedLength = folded ? (rest * FOLD_SHARE) / (1 - FOLD_SHARE) : 0;
  const saved = folded ? folded.to - folded.from - foldedLength : 0;
  const shown = length - saved;
  const position = (time: number) => {
    if (!folded || time <= folded.from) return (time - start) / shown;
    if (time >= folded.to) return (time - start - saved) / shown;
    return (folded.from - start + ((time - folded.from) / (folded.to - folded.from)) * foldedLength) / shown;
  };
  const timeAt = (at: number) => {
    if (shown <= 0) return start;
    const offset = at * shown;
    const before = folded ? folded.from - start : Infinity;
    if (!folded || offset <= before) return start + offset;
    if (offset >= before + foldedLength) return start + offset + saved;
    return folded.from + ((offset - before) / foldedLength) * (folded.to - folded.from);
  };
  return {
    lanes,
    timeAt,
    stays: stays.map((stay, index) => {
      const lane = lanes.indexOf(stay.entry.stage);
      const isFolded = stay.from === folded?.from && stay.to === folded.to;
      return shown > 0
        ? {
            ...stay,
            lane,
            folded: isFolded,
            start: position(stay.from),
            width: position(stay.to) - position(stay.from),
          }
        : { ...stay, lane, folded: false, start: index / stays.length, width: stay.ended ? 0 : 1 / stays.length };
    }),
    ticks: shown > 0 ? ticks(start, end, shown, position, folded, now) : [],
  };
}
