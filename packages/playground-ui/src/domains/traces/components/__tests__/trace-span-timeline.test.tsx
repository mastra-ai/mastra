// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getSpanTimingLayout } from '../../utils/span-timing';
import { formatHierarchicalSpans } from '../format-hierarchical-spans';
import type { SpanRowContext } from '../span-rows';
import { TraceSpanTimeline } from '../trace-span-timeline';
import type { TraceStreamingTimings } from '../trace-span-timeline';
import { nestedSpanFixture } from './fixtures/trace-spans';
import { formatDuration } from '@/utils/duration';

const scrollIntoView = vi.fn();
Element.prototype.scrollIntoView = scrollIntoView;

afterEach(() => {
  cleanup();
  scrollIntoView.mockClear();
});

// The child starts 250ms into the 1s root so its bar sits away from the origin.
const fixture = nestedSpanFixture.map(span =>
  span.spanId === 'child'
    ? { ...span, startedAt: new Date('2026-06-01T10:00:00.250Z'), endedAt: new Date('2026-06-01T10:00:00.750Z') }
    : span,
);
const hierarchicalSpans = formatHierarchicalSpans(fixture);

function Harness({
  initialExpanded = [],
  onSpanClick = () => {},
  revealSpanId,
  featuredSpanIds,
  streamingTimings,
  renderTrailing,
}: {
  initialExpanded?: string[];
  onSpanClick?: (id: string) => void;
  revealSpanId?: string;
  featuredSpanIds?: string[];
  streamingTimings?: TraceStreamingTimings;
  renderTrailing?: (ctx: SpanRowContext) => React.ReactNode;
}) {
  const [expandedSpanIds, setExpandedSpanIds] = useState<string[]>(initialExpanded);
  return (
    <TraceSpanTimeline
      hierarchicalSpans={hierarchicalSpans}
      onSpanClick={onSpanClick}
      expandedSpanIds={expandedSpanIds}
      setExpandedSpanIds={setExpandedSpanIds}
      revealSpanId={revealSpanId}
      featuredSpanIds={featuredSpanIds}
      streamingTimings={streamingTimings}
      renderTrailing={renderTrailing}
    />
  );
}

const rows = () => screen.getAllByLabelText(/^View details for span/);

describe('TraceSpanTimeline', () => {
  it('lists rows depth-first and only mounts children of expanded spans', () => {
    const { rerender } = render(<Harness />);
    expect(rows().map(r => r.getAttribute('aria-label'))).toEqual(['View details for span agent run']);

    rerender(<Harness initialExpanded={['root']} />);
    // Same component instance, state unchanged: still collapsed.
    expect(rows()).toHaveLength(1);

    cleanup();
    render(<Harness initialExpanded={['root']} />);
    expect(rows().map(r => r.getAttribute('aria-label'))).toEqual([
      'View details for span agent run',
      'View details for span weather tool',
    ]);
  });

  it('selects a span when its name is clicked', () => {
    const onSpanClick = vi.fn();
    render(<Harness initialExpanded={['root']} onSpanClick={onSpanClick} />);

    const row = screen.getByLabelText('View details for span weather tool');
    fireEvent.click(within(row).getByRole('button'));

    expect(onSpanClick).toHaveBeenCalledWith('child');
  });

  it('selects a span when anywhere on its row is clicked, except the expand toggle', () => {
    const onSpanClick = vi.fn();
    render(<Harness initialExpanded={['root']} onSpanClick={onSpanClick} />);

    const row = screen.getByLabelText('View details for span agent run');
    fireEvent.click(row);
    expect(onSpanClick).toHaveBeenCalledTimes(1);
    expect(onSpanClick).toHaveBeenCalledWith('root');

    fireEvent.click(within(row).getByRole('button', { name: 'Collapse children (1)' }));
    expect(onSpanClick).toHaveBeenCalledTimes(1);
  });

  it('toggles children with the single chevron at the end of the row', () => {
    render(<Harness />);
    expect(rows()).toHaveLength(1);

    const root = screen.getByLabelText('View details for span agent run');
    // Only one expansion control per row: the chevron follows the span name.
    expect(within(root).getAllByRole('button')).toHaveLength(2);
    expect(within(root).getAllByRole('button')[1]?.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(within(root).getByRole('button', { name: 'Expand children (1)' }));
    expect(rows()).toHaveLength(2);
    expect(within(root).getByRole('button', { name: 'Collapse children (1)' }).getAttribute('aria-expanded')).toBe(
      'true',
    );

    // Leaf rows have no chevron.
    const leaf = screen.getByLabelText('View details for span weather tool');
    expect(within(leaf).getAllByRole('button')).toHaveLength(1);

    fireEvent.click(within(root).getByRole('button', { name: 'Collapse children (1)' }));
    expect(rows()).toHaveLength(1);
  });

  it('positions each bar on the shared trace axis', () => {
    render(<Harness initialExpanded={['root']} />);
    const root = hierarchicalSpans[0];
    const child = root?.spans?.[0];
    if (!root || !child) throw new Error('fixture must have a root with one child');
    const layout = getSpanTimingLayout(child, root.latency, root.startTime);
    expect(layout).toEqual({ startShiftMs: 250, leftPercent: 25, widthPercent: 50 });

    const [rootBar, childBar] = screen.getAllByTestId('span-timeline-bar');
    expect([rootBar?.style.left, rootBar?.style.width]).toEqual(['0%', '100%']);
    expect([childBar?.style.left, childBar?.style.width]).toEqual([
      `${layout.leftPercent}%`,
      `${layout.widthPercent}%`,
    ]);

    // The duration is printed right where the bar ends.
    const childRow = screen.getByLabelText(`View details for span ${child.name}`);
    const duration = within(childRow).getByText(formatDuration(child.latency));
    expect(duration.style.left).toBe(`${layout.leftPercent + layout.widthPercent}%`);
  });

  it('scrolls the reveal span into view once its parent expands', () => {
    render(<Harness revealSpanId="child" featuredSpanIds={['root', 'child']} />);

    const row = screen.getByLabelText('View details for span weather tool');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.instances[0]).toBe(row);
  });

  it('labels the time axis from zero to the trace duration', () => {
    render(<Harness />);
    const axis = screen.getByLabelText('Trace time axis');
    expect(axis.textContent).toBe('0 ms250 ms500 ms750 ms1.00 s');
  });

  describe('when the trace streamed', () => {
    // The root runs for 1s, so each millisecond is a tenth of a percent of the axis.
    const startedAt = '2026-06-01T10:00:00.000Z';
    const streamed = { startedAt, timeToFirstChunkMs: 400, timeToFirstTokenMs: 150 };
    const timingRow = (name: string) => screen.queryByRole('group', { name });
    const barOf = (row: HTMLElement | null) => {
      const bar = row?.querySelector<HTMLElement>('[data-testid="streaming-timing-bar"]');
      return [bar?.style.left, bar?.style.width];
    };
    const openMetrics = () => fireEvent.click(screen.getByRole('button', { name: 'Metrics' }));

    it('keeps the timings folded under Metrics until the user opens it', () => {
      render(<Harness streamingTimings={streamed} />);

      const metrics = screen.getByRole('button', { name: 'Metrics' });
      expect(metrics.getAttribute('aria-expanded')).toBe('false');
      expect(timingRow('Time to first chunk')).toBeNull();
      expect(timingRow('Time to first token')).toBeNull();
    });

    it('shows each timing as its own dashed row above the spans once Metrics is open', () => {
      render(<Harness initialExpanded={['root']} streamingTimings={streamed} />);
      openMetrics();

      const firstChunk = screen.getByRole('group', { name: 'Time to first chunk' });
      const firstToken = screen.getByRole('group', { name: 'Time to first token' });
      expect(firstChunk.textContent).toBe('Time to first chunk400ms');
      expect(firstToken.textContent).toBe('Time to first token150ms');
      expect(barOf(firstChunk)).toEqual(['0%', '40%']);
      expect(barOf(firstToken)).toEqual(['25%', '15%']);

      const [firstSpanRow] = screen.getAllByLabelText(/^View details for span/);
      expect(firstToken.compareDocumentPosition(firstSpanRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('folds the timings away again when Metrics is closed', async () => {
      render(<Harness streamingTimings={streamed} />);
      openMetrics();
      openMetrics();

      await waitFor(() => expect(timingRow('Time to first chunk')).toBeNull());
    });

    it('shows only the time to first chunk when no time to first token was recorded', () => {
      render(<Harness streamingTimings={{ startedAt, timeToFirstChunkMs: 400, timeToFirstTokenMs: null }} />);
      openMetrics();

      expect(timingRow('Time to first chunk')?.textContent).toBe('Time to first chunk400ms');
      expect(timingRow('Time to first token')).toBeNull();
    });

    it('offers no Metrics when the trace has no time to first chunk', () => {
      render(<Harness streamingTimings={{ startedAt, timeToFirstChunkMs: null, timeToFirstTokenMs: null }} />);

      expect(screen.queryByRole('button', { name: 'Metrics' })).toBeNull();
    });
  });

  describe('with a trailing cell', () => {
    const renderTrailing = (ctx: SpanRowContext) => <span>{`cost ${ctx.span.id}`}</span>;

    it("shows the host's cell at the end of each row, inside the row it belongs to", () => {
      render(<Harness initialExpanded={['root']} renderTrailing={renderTrailing} />);

      // The row element carries the hover and selection background, so the cell must sit inside it, after the bar.
      const childRow = screen.getByLabelText('View details for span weather tool');
      const cell = within(childRow).getByText('cost child');
      const bar = within(childRow).getByTestId('span-timeline-bar');
      expect(bar.compareDocumentPosition(cell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      within(screen.getByLabelText('View details for span agent run')).getByText('cost root');
    });

    it('selects the span when its trailing cell is clicked', () => {
      const onSpanClick = vi.fn();
      render(<Harness initialExpanded={['root']} renderTrailing={renderTrailing} onSpanClick={onSpanClick} />);

      fireEvent.click(screen.getByText('cost child'));

      expect(onSpanClick).toHaveBeenCalledTimes(1);
      expect(onSpanClick).toHaveBeenCalledWith('child');
    });

    it('keeps a trailing render of several nodes in one cell at the end of its row', () => {
      render(
        <TraceSpanTimeline
          hierarchicalSpans={hierarchicalSpans}
          onSpanClick={() => {}}
          expandedSpanIds={['root']}
          renderTrailing={ctx => (
            <>
              <span>cost</span>
              <span>{`$${ctx.depth + 1}`}</span>
            </>
          )}
        />,
      );

      // Each child of the row is one cell of the grid: the name, the bar, then the trailing cell. Nodes placed as cells of
      // their own would wrap past the trailing column, under the span name.
      const row = screen.getByLabelText('View details for span weather tool');
      expect(row.children).toHaveLength(3);
      expect(row.lastElementChild?.textContent).toBe('cost$2');
    });
  });

  it('offers no Metrics without streaming timings', () => {
    render(<Harness initialExpanded={['root']} />);

    expect(screen.queryByRole('button', { name: 'Metrics' })).toBeNull();
  });
});
