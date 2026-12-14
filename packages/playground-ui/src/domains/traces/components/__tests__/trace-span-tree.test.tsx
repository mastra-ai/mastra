// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { formatHierarchicalSpans } from '../format-hierarchical-spans';
import type { SpanRowContext } from '../span-rows';
import { TraceSpanTree } from '../trace-span-tree';
import { deepTraceFixture, nestedSpanFixture } from './fixtures/trace-spans';

// jsdom has no layout, so it ships no scrollIntoView.
const scrollIntoView = vi.fn();
Element.prototype.scrollIntoView = scrollIntoView;

afterEach(() => {
  cleanup();
  scrollIntoView.mockClear();
});

const hierarchicalSpans = formatHierarchicalSpans(nestedSpanFixture);

// The tree reveals rows only once their ancestors expand, and expansion is owned by the
// caller, so the harness holds that state the way the trace panel and the thread view do.
function Harness({
  revealSpanId,
  renderTrailing,
}: {
  revealSpanId?: string;
  renderTrailing?: (ctx: SpanRowContext) => React.ReactNode;
}) {
  const [expandedSpanIds, setExpandedSpanIds] = useState<string[]>([]);
  return (
    <TraceSpanTree
      hierarchicalSpans={hierarchicalSpans}
      onSpanClick={() => {}}
      expandedSpanIds={expandedSpanIds}
      setExpandedSpanIds={setExpandedSpanIds}
      featuredSpanIds={['root', 'child']}
      revealSpanId={revealSpanId}
      renderTrailing={renderTrailing}
    />
  );
}

describe('TraceSpanTree — revealing a span', () => {
  it('scrolls the reveal span into view once its parent expands', () => {
    render(<Harness revealSpanId="child" />);

    // The child was not mounted at first render: the featured-ancestor effect expanded the root.
    const row = screen.getByLabelText('View details for span weather tool');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.instances[0]).toBe(row);
  });

  it('scrolls the new row when the reveal span changes', () => {
    const { rerender } = render(<Harness revealSpanId="child" />);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    rerender(<Harness revealSpanId="root" />);

    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(scrollIntoView.mock.instances[1]).toBe(screen.getByLabelText('View details for span agent run'));
  });

  it('does not scroll when no reveal span is set', () => {
    render(<Harness />);

    screen.getByLabelText('View details for span weather tool');
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

describe('TraceSpanTree — connector lines', () => {
  const deepSpans = formatHierarchicalSpans(deepTraceFixture);

  function DeepHarness({ renderTrailing }: { renderTrailing?: (ctx: SpanRowContext) => React.ReactNode }) {
    const [expandedSpanIds, setExpandedSpanIds] = useState(['root', 'gen-1', 'tool-1', 'wf-1']);
    return (
      <TraceSpanTree
        hierarchicalSpans={deepSpans}
        onSpanClick={() => {}}
        expandedSpanIds={expandedSpanIds}
        setExpandedSpanIds={setExpandedSpanIds}
        renderTrailing={renderTrailing}
      />
    );
  }

  const guidesIn = (spanName: string) =>
    within(screen.getByLabelText(`View details for span ${spanName}`)).queryAllByTestId('span-tree-guide');

  it('keeps an ancestor level connected while that ancestor still has siblings below', () => {
    const guidesById: Record<string, boolean[]> = {};
    render(
      <DeepHarness
        renderTrailing={ctx => {
          guidesById[ctx.span.id] = ctx.guides;
          return null;
        }}
      />,
    );

    // root → [gen-1 → [tool-1 → [http-1], mem-1], wf-1 → [step-1, gen-2]]
    expect(guidesById).toEqual({
      root: [],
      'gen-1': [],
      'tool-1': [true],
      'http-1': [true, true],
      'mem-1': [true],
      'wf-1': [],
      'step-1': [false],
      'gen-2': [false],
    });

    // http-1 sits under gen-1 and tool-1, which both have siblings further down.
    expect(guidesIn('http fetch')).toHaveLength(2);
    expect(guidesIn('memory lookup')).toHaveLength(1);
    // wf-1 is the root's last child, so nothing continues past its subtree.
    expect(guidesIn('step normalize')).toHaveLength(0);
  });
});

describe('TraceSpanTree — trailing cell', () => {
  it('shows the span duration under each span name', () => {
    render(<Harness />);

    // Both fixture spans last exactly one second.
    expect(screen.getAllByText('1s')).toHaveLength(2);
    // The duration sits on its own line under the name, inside the same row.
    const root = screen.getByLabelText('View details for span agent run');
    expect(within(root).getByRole('button', { name: /agent run/ }).textContent).toBe('agent run');
    within(root).getByText('1s');
  });

  it('separates the span kind from its name with a chevron and drops the quotes', () => {
    const spans = formatHierarchicalSpans(nestedSpanFixture).map(span => ({
      ...span,
      name: "agent run: 'chef-agent'",
    }));
    render(<TraceSpanTree hierarchicalSpans={spans} onSpanClick={() => {}} />);

    const row = screen.getByLabelText("View details for span agent run: 'chef-agent'");
    expect(within(row).getByRole('button', { name: /chef-agent/ }).textContent).toBe('agent run›chef-agent');
  });

  it('renders a custom trailing cell with the row context', () => {
    const renderTrailing = vi.fn((ctx: SpanRowContext) => <span>{`${ctx.span.id}@${ctx.depth}`}</span>);
    render(<Harness renderTrailing={renderTrailing} />);

    screen.getByText('root@0');
    screen.getByText('child@1');
    // The duration line is kept alongside the custom trailing cell.
    expect(screen.getAllByText('1s')).toHaveLength(2);
  });

  it('treats the trailing cell as part of its row: clicking it selects that span', () => {
    function SelectableHarness() {
      const [selectedSpanId, setSelectedSpanId] = useState<string>();
      return (
        <TraceSpanTree
          hierarchicalSpans={hierarchicalSpans}
          onSpanClick={setSelectedSpanId}
          selectedSpanId={selectedSpanId}
          expandedSpanIds={['root']}
          renderTrailing={ctx => <span>{`bar ${ctx.span.id}`}</span>}
        />
      );
    }
    render(<SelectableHarness />);

    // The row element carries the hover and selection background, so the trailing cell must sit inside it.
    const childRow = screen.getByLabelText('View details for span weather tool');
    expect(within(childRow).getByText('bar child')).toBeTruthy();

    fireEvent.click(screen.getByText('bar child'));

    expect(childRow.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByLabelText('View details for span agent run').getAttribute('aria-selected')).toBe('false');
  });

  it('keeps a trailing render of several nodes in one cell at the end of its row', () => {
    render(
      <TraceSpanTree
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

    // Each child of the row is one cell of the grid: the name, then the trailing cell. Nodes placed as cells of
    // their own would wrap past the trailing column, under the span name.
    const row = screen.getByLabelText('View details for span weather tool');
    expect(row.children).toHaveLength(2);
    expect(row.lastElementChild?.textContent).toBe('cost$2');
  });
});
