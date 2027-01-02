import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { TimelineChart, TimelineChartAxis, TimelineChartTrack } from './timeline-chart';
import type { TimelineChartEvent, TimelineChartPoint } from './timeline-chart-utils';
import { Txt } from '@/ds/components/Txt';

const meta: Meta<typeof TimelineChart> = {
  title: 'Metrics/TimelineChart',
  component: TimelineChart,
  parameters: { layout: 'fullscreen' },
};

export default meta;
type Story = StoryObj<typeof TimelineChart>;

// A 40-minute agent thread with observational memory: messages fill the context until the
// observation threshold, an observation compresses them, and observations pile up until a reflection.
const START = Date.UTC(2026, 11, 2, 14, 0);
const MINUTE = 60_000;
const OBSERVATION_THRESHOLD = 30_000;
const REFLECTION_THRESHOLD = 40_000;

const messages: TimelineChartEvent[] = Array.from({ length: 34 }, (_, index) => ({
  x: START + index * 70_000 + (index % 3) * 9_000,
  id: `msg-${index}`,
  label: index % 2 === 0 ? 'User message' : 'Assistant message',
}));

const observedAt = [
  START + 9 * MINUTE,
  START + 17 * MINUTE,
  START + 24 * MINUTE,
  START + 31 * MINUTE,
  START + 37 * MINUTE,
];
const REFLECTED_AT = START + 25 * MINUTE;
const reflectedAt = [REFLECTED_AT];

// Pending message tokens: a reading every few messages, peaking just before each observation and
// dropping right after it. Most messages fall between readings.
const pendingTokens: TimelineChartPoint[] = [
  ...messages
    .filter((_, index) => index % 3 === 0)
    .map((message, index) => {
      const lastObservation = observedAt.filter(time => time <= message.x).at(-1) ?? START;
      const sinceObservation = messages.filter(other => other.x > lastObservation && other.x <= message.x).length;
      return { x: message.x, y: sinceObservation * 3_400 + (index % 2) * 500 };
    }),
  ...observedAt.flatMap((x, index) => [
    { x: x - 1_000, y: OBSERVATION_THRESHOLD - (index % 2) * 1_800 },
    { x: x + 1_000, y: 1_200 },
  ]),
];

// Observation tokens step up with each observation and fall back after the reflection.
const observationTokens: TimelineChartPoint[] = observedAt.map((x, index) => ({
  x,
  y: x > REFLECTED_AT ? 9_000 + (index - 2) * 7_400 : 8_200 + index * 11_600,
}));

const observations: TimelineChartEvent[] = observedAt.map((x, index) => ({
  x,
  id: `obs-${index}`,
  label: `Observation ${index + 1}`,
}));

const bufferedTokens: TimelineChartPoint[] = [
  { x: START + 6 * MINUTE, y: 0 },
  { x: START + 7 * MINUTE, y: 4_100 },
  { x: START + 9 * MINUTE, y: 0 },
  { x: START + 15 * MINUTE, y: 5_600 },
  { x: START + 17 * MINUTE, y: 0 },
  { x: START + 22 * MINUTE, y: 6_900 },
  { x: START + 24 * MINUTE, y: 0 },
  { x: START + 29 * MINUTE, y: 4_800 },
  { x: START + 31 * MINUTE, y: 0 },
];

const reflections: TimelineChartEvent[] = reflectedAt.map((x, index) => ({
  x,
  id: `ref-${index}`,
  label: 'Reflection',
}));

function ObservationalMemory({ domain }: { domain: [number, number] }) {
  const [selected, setSelected] = useState<TimelineChartEvent>();
  return (
    <div className="grid w-full gap-4 p-8">
      <TimelineChart domain={domain}>
        <TimelineChartTrack
          label="Messages"
          color="var(--chart-green)"
          points={pendingTokens}
          valueLabel="Pending tokens"
          events={messages}
          threshold={OBSERVATION_THRESHOLD}
          onEventClick={setSelected}
        />
        <TimelineChartTrack
          label="Observations"
          color="var(--chart-amber)"
          points={observationTokens}
          valueLabel="Observation tokens"
          events={observations}
          threshold={REFLECTION_THRESHOLD}
          onEventClick={setSelected}
        />
        <TimelineChartTrack
          label="Buffered obs"
          color="var(--chart-pink)"
          points={bufferedTokens}
          valueLabel="Buffered tokens"
          threshold={REFLECTION_THRESHOLD}
        />
        <TimelineChartTrack
          label="Reflections"
          color="var(--chart-pink)"
          events={reflections}
          onEventClick={setSelected}
        />
        <TimelineChartAxis />
      </TimelineChart>
      <Txt variant="caption" tone="muted">
        {selected ? `Selected: ${selected.label ?? selected.id}` : 'Click a dot or tick to select it'}
      </Txt>
    </div>
  );
}

export const ObservationalMemoryThread: Story = {
  render: () => <ObservationalMemory domain={[START, START + 40 * MINUTE]} />,
};

/** A narrower `domain` zooms in; tracks clip to it and the axis follows. */
export const Zoomed: Story = {
  render: () => <ObservationalMemory domain={[START + 14 * MINUTE, START + 26 * MINUTE]} />,
};
