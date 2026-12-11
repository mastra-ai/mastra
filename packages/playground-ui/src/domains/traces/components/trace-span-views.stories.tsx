import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, within } from 'storybook/test';
import type { UISpan } from '../types';
import type { SpanRowContext } from './span-rows';
import { TraceSpanTimeline } from './trace-span-timeline';
import { TraceSpanTree } from './trace-span-tree';
import { Txt } from '@/ds/components/Txt';
import { IconGanttChart } from '@/ds/icons/central/IconGanttChart';

const base = new Date('2026-06-01T10:00:00.000Z').getTime();
const at = (ms: number) => new Date(base + ms).toISOString();

// Each span gets a real window so the timeline bars are nested inside their parent.
function span(id: string, name: string, type: string, start: number, end: number, spans?: UISpan[]): UISpan {
  return { id, name, type, latency: end - start, startTime: at(start), endTime: at(end), spans };
}

const hierarchicalSpans: UISpan[] = [
  span('root', 'agent run', 'agent_run', 0, 1200, [
    span('gen-1', 'llm generation', 'model_generation', 10, 500, [
      span('tool-1', 'weather tool', 'tool_call', 20, 300, [span('http-1', 'http fetch', 'tool_call', 30, 250)]),
      span('mem-1', 'memory lookup', 'memory_operation', 320, 480),
    ]),
    span('wf-1', 'workflow run', 'workflow_run', 520, 1150, [
      span('step-1', 'step normalize', 'workflow_step', 530, 700),
      span('gen-2', 'llm generation', 'model_generation', 720, 1140),
    ]),
  ]),
];

/**
 * Share of the whole trace each span takes, printed at the end of the row. Returned as two nodes (icon,
 * value) on purpose: the row keeps them together in its one trailing cell.
 */
const latencyShare = ({ span, overallLatency }: SpanRowContext) => (
  <>
    <span data-share-part aria-hidden className="text-neutral3 ml-2 flex items-center self-center [&>svg]:size-icon-sm">
      <IconGanttChart />
    </span>
    <Txt data-share-part as="span" variant="caption" tone="muted" numeric className="mr-2 ml-1 self-center">
      {overallLatency ? `${Math.round((span.latency / overallLatency) * 100)}%` : '—'}
    </Txt>
  </>
);

/** In a real browser: every part of every trailing cell stays on its row's line, after the name (and bar). */
async function expectTrailingOnRowLine({ canvasElement }: { canvasElement: HTMLElement }) {
  const rows = await within(canvasElement).findAllByLabelText(/^View details for span/);
  for (const row of rows) {
    const nameCell = row.firstElementChild?.getBoundingClientRect();
    const parts = row.querySelectorAll('[data-share-part]');
    await expect(parts).toHaveLength(2);
    for (const part of parts) {
      const rect = part.getBoundingClientRect();
      await expect(rect.left).toBeGreaterThanOrEqual(nameCell?.right ?? Infinity);
      await expect(rect.top).toBeLessThan(nameCell?.bottom ?? -Infinity);
    }
  }
}

type ViewsProps = {
  view: 'tree' | 'timeline' | 'both';
  withTrailing?: boolean;
  /** Streams from the root's start: first chunk at 180ms, first token at 260ms (timeline "Metrics" rows). */
  streamed?: boolean;
};

function Views({ view, withTrailing, streamed }: ViewsProps) {
  const [expandedSpanIds, setExpandedSpanIds] = useState<string[]>(['root', 'gen-1', 'wf-1']);
  const [selectedSpanId, setSelectedSpanId] = useState<string | undefined>('tool-1');
  const shared = {
    hierarchicalSpans,
    expandedSpanIds,
    setExpandedSpanIds,
    selectedSpanId,
    onSpanClick: (id: string) => setSelectedSpanId(prev => (prev === id ? undefined : id)),
    renderTrailing: withTrailing ? latencyShare : undefined,
  };

  return (
    <div className="grid gap-6" style={{ gridTemplateColumns: view === 'both' ? '1fr 1fr' : '1fr' }}>
      {view !== 'timeline' && (
        <div className="rounded-md bg-card p-2">
          <TraceSpanTree {...shared} />
        </div>
      )}
      {view !== 'tree' && (
        <div className="rounded-md bg-card p-2">
          <TraceSpanTimeline
            {...shared}
            streamingTimings={
              streamed ? { startedAt: at(0), timeToFirstChunkMs: 180, timeToFirstTokenMs: 260 } : undefined
            }
          />
        </div>
      )}
    </div>
  );
}

const meta = {
  title: 'Domains/Traces/TraceSpanViews',
  component: Views,
  parameters: { layout: 'padded' },
} satisfies Meta<typeof Views>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Tree: Story = { args: { view: 'tree' } };
/** A trailing cell is part of its row: hovering or selecting the row covers it too. */
export const TreeWithTrailing: Story = { args: { view: 'tree', withTrailing: true }, play: expectTrailingOnRowLine };
export const Timeline: Story = { args: { view: 'timeline' } };
/**
 * The trailing cell takes its own column after the bars, sized to its widest cell. It is part of its
 * row like in the tree; the axis and the "Metrics" rows leave that column empty.
 */
export const TimelineWithTrailing: Story = {
  args: { view: 'timeline', withTrailing: true, streamed: true },
  play: expectTrailingOnRowLine,
};
/** Both views share expansion and selection state, so rows stay aligned. */
export const SideBySide: Story = { args: { view: 'both' } };
