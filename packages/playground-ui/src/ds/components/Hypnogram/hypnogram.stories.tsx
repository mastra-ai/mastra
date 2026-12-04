import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import {
  Hypnogram,
  HypnogramAxis,
  HypnogramLaneLabels,
  HypnogramLegend,
  HypnogramLegendItem,
  HypnogramPlot,
} from './index';
import type { HypnogramSegment } from './index';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

const lanes = [
  { id: 'awake', label: 'Awake' },
  { id: 'rem', label: 'REM' },
  { id: 'core', label: 'Core' },
  { id: 'deep', label: 'Deep' },
];
const color: Record<string, string> = {
  awake: 'text-chart-orange',
  rem: 'text-chart-cyan',
  core: 'text-chart-blue',
  deep: 'text-chart-purple',
};
const night: [string, number][] = [
  ['awake', 0.04],
  ['core', 0.1],
  ['deep', 0.08],
  ['core', 0.12],
  ['rem', 0.06],
  ['core', 0.1],
  ['deep', 0.05],
  ['core', 0.09],
  ['rem', 0.1],
  ['awake', 0.02],
  ['core', 0.1],
  ['rem', 0.14],
];

function segmentsOf(stays: [string, number][], extra: (lane: string) => Partial<HypnogramSegment> = () => ({})) {
  const total = stays.reduce((sum, [, share]) => sum + share, 0);
  let start = 0;
  return stays.map(([lane, share], index): HypnogramSegment => {
    const segment = {
      id: String(index),
      lane,
      start,
      end: start + share / total,
      className: color[lane],
      ...extra(lane),
    };
    start = segment.end;
    return segment;
  });
}

const NIGHT_START = 23 * 60;
const NIGHT_LENGTH = 8 * 60;

/** The story's clock: the plot spans 23:00 to 07:00. */
function clock(at: number) {
  const minutes = Math.round(NIGHT_START + at * NIGHT_LENGTH) % (24 * 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function length(segment: HypnogramSegment) {
  const minutes = Math.round((segment.end - segment.start) * NIGHT_LENGTH);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
}

type ChartProps = {
  segments: HypnogramSegment[];
  /** Tailwind width of the card, to try narrow layouts. */
  width?: string;
};

function Chart({ segments, width = 'w-96' }: ChartProps) {
  const [active, setActive] = useState<string>();
  const shown = segments.find(segment => segment.id === active);
  const hatched = segments.some(segment => segment.fill === 'hatched');
  return (
    <div className={cn(width, 'flex flex-col gap-2 rounded-lg border border-border bg-surface-panel p-3')}>
      <Txt as="p" variant="caption" tone={shown ? undefined : 'muted'} className="truncate">
        {shown
          ? `${lanes.find(lane => lane.id === shown.lane)?.label} · ${
              shown.shape === 'point'
                ? clock(shown.start)
                : `${clock(shown.start)}–${clock(shown.end)} · ${length(shown)}`
            }${shown.broken ? ' (drawn shorter)' : ''}`
          : 'Hover the chart, or focus it and use the arrow keys'}
      </Txt>
      <Hypnogram lanes={lanes} segments={segments} active={active}>
        <HypnogramLaneLabels>
          {lane => (
            <Txt as="span" variant="caption" tone="muted">
              {lane.label}
            </Txt>
          )}
        </HypnogramLaneLabels>
        <HypnogramPlot
          onScrub={setActive}
          tooltip={(at, segment) =>
            `${clock(at)}${segment ? ` · ${lanes.find(lane => lane.id === segment.lane)?.label}` : ''}`
          }
        />
        <HypnogramAxis
          ticks={[
            { at: 0, label: '23:00' },
            { at: 0.375, label: '02:00' },
            { at: 0.75, label: '05:00' },
          ]}
        />
        <HypnogramLegend>
          <HypnogramLegendItem>Asleep</HypnogramLegendItem>
          {hatched ? <HypnogramLegendItem fill="hatched">Awake</HypnogramLegendItem> : null}
        </HypnogramLegend>
      </Hypnogram>
    </div>
  );
}

const meta: Meta<typeof Chart> = {
  title: 'Metrics/Hypnogram',
  component: Chart,
  parameters: { layout: 'centered' },
};

export default meta;
type Story = StoryObj<typeof Chart>;

const restless = (lane: string): Partial<HypnogramSegment> => ({ fill: lane === 'awake' ? 'hatched' : 'solid' });
const squeezed = (segments: HypnogramSegment[], share: number) =>
  segments.map(segment => ({ ...segment, start: segment.start * share, end: segment.end * share }));

/** A full night: solid stretches, hatched awake time, bands between every change of lane. */
export const Default: Story = {
  args: { segments: segmentsOf(night, restless) },
};

/** Still going: the last stretch carries a pulsing marker at its end. */
export const Live: Story = {
  args: {
    segments: [
      ...squeezed(segmentsOf(night.slice(0, -1), restless), 0.9),
      { id: 'now', lane: 'rem', start: 0.9, end: 1, className: color.rem, marker: 'pulse' },
    ],
  },
};

/** Still going, but resting: a hatched last stretch with an open marker. */
export const LiveResting: Story = {
  args: {
    segments: [
      ...squeezed(segmentsOf(night.slice(0, -1), restless), 0.85),
      { id: 'now', lane: 'awake', start: 0.85, end: 1, className: color.awake, fill: 'hatched', marker: 'open' },
    ],
  },
};

/** Ends on a moment rather than a stretch: a point in its own container. */
export const EndsOnPoint: Story = {
  args: {
    segments: [
      ...squeezed(segmentsOf(night.slice(0, -1), restless), 1),
      { id: 'end', lane: 'awake', start: 1, end: 1, className: color.awake, shape: 'point' },
    ],
  },
};

/**
 * Gaps in the data: the last stretch ends early and the point comes later. The chart still lands
 * the band inside both containers; the point sits over the end of the stretch before it.
 */
export const GapBeforePoint: Story = {
  args: {
    segments: [
      { id: 'a', lane: 'core', start: 0, end: 0.4, className: color.core },
      { id: 'b', lane: 'deep', start: 0.4, end: 0.8, className: color.deep },
      { id: 'c', lane: 'rem', start: 1, end: 1, className: color.rem, shape: 'point' },
    ],
  },
};

/** A long wait the host drew shorter carries a break; its real length belongs in the host's readout. */
export const LongWaitShortened: Story = {
  args: {
    segments: [
      { id: 'a', lane: 'awake', start: 0, end: 0.25, className: color.awake, fill: 'hatched', broken: true },
      { id: 'b', lane: 'core', start: 0.25, end: 0.6, className: color.core },
      { id: 'c', lane: 'deep', start: 0.6, end: 1, className: color.deep },
      { id: 'd', lane: 'rem', start: 1, end: 1, className: color.rem, shape: 'point' },
    ],
  },
};

/** Jumps across lanes it never visits, and back again. */
export const SkippedLanes: Story = {
  args: {
    segments: segmentsOf([
      ['awake', 0.2],
      ['deep', 0.3],
      ['awake', 0.1],
      ['deep', 0.4],
    ]),
  },
};

/** Many quick changes: very short stretches stay visible and neighbouring bands never leave slits. */
export const RapidChanges: Story = {
  args: {
    segments: segmentsOf(
      Array.from({ length: 16 }, (_, index): [string, number] => [index % 2 ? 'core' : 'deep', index % 3 ? 0.02 : 0.1]),
    ),
  },
};

/** The same night in a narrow card. */
export const Narrow: Story = {
  args: { segments: segmentsOf(night, restless), width: 'w-56' },
};

/** Colours from `color` instead of a class. */
export const CustomColors: Story = {
  args: {
    segments: segmentsOf(night).map(segment => ({
      ...segment,
      className: undefined,
      color: segment.lane === 'deep' ? '#e879f9' : '#94a3b8',
    })),
  },
};
