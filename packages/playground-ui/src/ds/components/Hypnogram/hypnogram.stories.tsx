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

function Chart({ segments }: { segments: HypnogramSegment[] }) {
  const [active, setActive] = useState<string>();
  return (
    <div className="w-96 rounded-lg border border-border bg-surface-panel p-3">
      <Hypnogram lanes={lanes} segments={segments} active={active}>
        <HypnogramLaneLabels>
          {lane => (
            <Txt as="span" variant="caption" tone="muted">
              {lane.label}
            </Txt>
          )}
        </HypnogramLaneLabels>
        <HypnogramPlot onScrub={setActive} />
        <HypnogramAxis
          ticks={[
            { at: 0, label: '23:00' },
            { at: 0.36, label: '02:00' },
            { at: 0.72, label: '05:00' },
          ]}
        />
        <HypnogramLegend>
          <HypnogramLegendItem>Asleep</HypnogramLegendItem>
          <HypnogramLegendItem fill="hatched">Awake</HypnogramLegendItem>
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

export const Default: Story = {
  args: { segments: segmentsOf(night, lane => ({ fill: lane === 'awake' ? 'hatched' : 'solid' })) },
};

export const LiveWithEnd: Story = {
  args: {
    segments: [
      ...segmentsOf(night.slice(0, -1)).map(segment => ({
        ...segment,
        end: segment.end * 0.9,
        start: segment.start * 0.9,
      })),
      { id: 'now', lane: 'rem', start: 0.9, end: 1, className: color.rem, marker: 'pulse' },
    ],
  },
};

export const LongWaitFolded: Story = {
  args: {
    segments: [
      { id: 'a', lane: 'awake', start: 0, end: 0.25, className: color.awake, fill: 'hatched', caption: '11d 5h' },
      { id: 'b', lane: 'core', start: 0.25, end: 0.6, className: color.core },
      { id: 'c', lane: 'deep', start: 0.6, end: 0.95, className: color.deep },
      { id: 'd', lane: 'rem', start: 1, end: 1, className: color.rem, shape: 'point' },
    ],
  },
};
