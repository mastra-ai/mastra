// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TraceInFlight } from './compositions/fixture-trace';
import { FullTracePanel } from './compositions/full-trace-panel';
import type { FullTracePanelProps } from './compositions/full-trace-panel';
import { deepTraceFixture, nestedSpanFixture, rootSpanFixture } from './fixtures/trace-spans';
import { installHighlightApi } from '@/test/highlight-api';
import type { HighlightApiHarness } from '@/test/highlight-api';

// Rendered without a Mastra client or a React Query provider: the view draws what it is given and fetches nothing.
const baseProps: FullTracePanelProps = {
  traceId: 'trace-1',
  spans: rootSpanFixture,
  onClose: vi.fn(),
  onDownloadTrace: vi.fn(),
  placement: 'traces-list',
};

/** A host that holds the open span, as every host does (in its URL or its state), and passes it back to the panel. */
function SelectionHost(props: FullTracePanelProps) {
  const [spanId, setSpanId] = useState(props.initialSpanId);
  return (
    <FullTracePanel
      {...props}
      initialSpanId={spanId}
      onSpanSelect={next => {
        setSpanId(next);
        props.onSpanSelect?.(next);
      }}
    />
  );
}

const isSelectedRow = (name: string) =>
  screen.getByLabelText(`View details for span ${name}`).getAttribute('aria-selected') === 'true';

// jsdom has no layout, so it ships no scrollIntoView.
const scrollIntoView = vi.fn();
Element.prototype.scrollIntoView = scrollIntoView;

afterEach(() => {
  cleanup();
  scrollIntoView.mockClear();
});

describe('TracePanel, fully composed — span panel slot', () => {
  it('renders the span panel content inside the same card, next to the trace content, once a span is open', () => {
    render(
      <FullTracePanel
        {...baseProps}
        initialSpanId="root"
        spanPanelSlot={<div data-testid="span-detail">span content</div>}
      />,
    );

    const spanDetail = screen.getByTestId('span-detail');
    // Same card: the slot lives inside the panel's single <section> root.
    expect(document.body.querySelector('[data-slot="data-panel-popup"] section')?.contains(spanDetail)).toBe(true);
    // Trace content still renders alongside it.
    expect(screen.getByText(/agent run/i)).toBeTruthy();
  });

  it('renders no split when the slot is omitted', () => {
    render(<FullTracePanel {...baseProps} />);
    expect(screen.queryByTestId('span-detail')).toBeNull();
  });
});

describe('TracePanel, fully composed — search highlighting', () => {
  let harness: HighlightApiHarness;

  beforeEach(() => {
    harness = installHighlightApi();
  });

  afterEach(() => {
    // Unmount first: the hook clears its registry entry on teardown.
    cleanup();
    harness.restore();
  });

  const renderWithSpanPanel = () =>
    render(
      <FullTracePanel
        {...baseProps}
        initialSpanId="root"
        spanPanelSlot={
          <div data-testid="span-detail">
            <p>agent run details</p>
            <p>tool call</p>
          </div>
        }
      />,
    );

  const search = (value: string) => {
    fireEvent.change(screen.getByPlaceholderText('Search spans'), { target: { value } });
  };

  it('highlights matching span names in the timeline tree', () => {
    render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} />);

    search('weather');

    expect(harness.highlightedText()).toEqual(['weather']);
  });

  it('highlights matches in the timeline tree and the span panel at once', () => {
    renderWithSpanPanel();

    search('agent');

    // The tree row "agent run" plus "agent run details" in the span detail.
    expect(harness.highlightedText()).toEqual(['agent', 'agent']);
  });

  it('does not highlight the span type legend', () => {
    render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} />);

    search('tool');

    // "weather tool" matches; the "Tool" legend label is chrome, not trace content.
    expect(harness.highlightedText()).toEqual(['tool']);
  });

  it('does not highlight the trace name in the panel header', () => {
    renderWithSpanPanel();

    search('agent');

    const heading = screen.getByRole('heading');
    expect(harness.highlightedIn().some(element => heading.contains(element))).toBe(false);
  });

  it('does not highlight the trace metadata above the timeline', () => {
    renderWithSpanPanel();

    // "Started at" is a metadata label, not span content.
    search('started');

    expect(harness.highlightedText()).toEqual([]);
  });

  it('waits for a second character before highlighting', () => {
    renderWithSpanPanel();

    search('a');

    expect(harness.highlights.set).not.toHaveBeenCalled();
  });

  it('paints the whole name of a span matched only by its metadata', async () => {
    render(<FullTracePanel {...baseProps} spans={deepTraceFixture} />);

    // 'pgvector' lives in the memory span's metadata and in no span name.
    search('pgvector');

    // The rows are marked once the filtered tree commits, one frame after the query.
    await waitFor(() => expect(harness.highlightedText('search-result-indirect')).toEqual(['memory lookup']));
    expect(harness.highlightedText()).toEqual([]);
  });

  it('leaves a span matched by its name on the normal highlight', async () => {
    render(<FullTracePanel {...baseProps} spans={deepTraceFixture} />);

    search('memory');

    await waitFor(() => expect(harness.highlightedText()).toEqual(['memory']));
    expect(harness.highlightedText('search-result-indirect')).toEqual([]);
  });

  it('removes the highlight when the search field is cleared', () => {
    renderWithSpanPanel();
    search('agent');
    harness.highlights.set.mockClear();

    search('');

    expect(harness.highlights.set).not.toHaveBeenCalled();
    expect(harness.highlights.delete).toHaveBeenCalledWith('search-result');
  });
});

describe('TracePanel, fully composed — className passthrough', () => {
  it('applies the provided className to the panel root', () => {
    render(<FullTracePanel {...baseProps} className="h-full" />);

    expect(document.body.querySelector('[data-slot="data-panel-popup"] section')?.className).toContain('h-full');
  });
});

describe('TracePanel, fully composed — header and toolbar actions', () => {
  const toolbar = () => screen.getByRole('toolbar', { name: 'Trace actions' });

  it('keeps navigation, close and every trace action visible, with no overflow menu', () => {
    render(<FullTracePanel {...baseProps} onPrevious={vi.fn()} onNext={vi.fn()} onEvaluateTrace={vi.fn()} />);

    expect(screen.getByRole('button', { name: /previous trace/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /next trace/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /close trace/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /score trace/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download trace JSON' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open trace actions' })).toBeNull();
  });

  it('keeps navigation, the trace id and close in the header, and the trace actions in the toolbar', () => {
    render(<FullTracePanel {...baseProps} onPrevious={vi.fn()} onNext={vi.fn()} onEvaluateTrace={vi.fn()} />);

    expect(within(toolbar()).queryByRole('button', { name: /close trace/i })).toBeNull();
    expect(within(toolbar()).queryByRole('button', { name: /next trace/i })).toBeNull();
    expect(within(toolbar()).getByRole('button', { name: /score trace/i })).toBeTruthy();
    expect(within(toolbar()).getByRole('button', { name: 'Download trace JSON' })).toBeTruthy();
  });

  it('puts Score trace first, then the dataset action, with the download right after', () => {
    render(<FullTracePanel {...baseProps} onEvaluateTrace={vi.fn()} onSaveAsDatasetItem={vi.fn()} />);

    const buttons = within(toolbar())
      .getAllByRole('button')
      .map(button => button.getAttribute('aria-label') ?? button.textContent);
    const order = ['Score trace', 'Add to dataset', 'Download trace JSON'].map(name =>
      buttons.findIndex(label => label?.includes(name)),
    );
    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('still saves the dataset item against the root span from the header', () => {
    const onSaveAsDatasetItem = vi.fn();
    render(<FullTracePanel {...baseProps} onSaveAsDatasetItem={onSaveAsDatasetItem} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add to dataset' }));

    expect(onSaveAsDatasetItem).toHaveBeenCalledWith({ traceId: 'trace-1', rootSpanId: 'root' });
  });

  it('waits for the trace to load before saving it as a dataset item', () => {
    const onSaveAsDatasetItem = vi.fn();
    const { rerender } = render(
      <TraceInFlight inFlight>
        <FullTracePanel {...baseProps} spans={[]} onSaveAsDatasetItem={onSaveAsDatasetItem} />
      </TraceInFlight>,
    );

    const addToDataset = screen.getByRole('button', { name: 'Add to dataset' });
    expect(addToDataset).toHaveProperty('disabled', true);
    fireEvent.click(addToDataset);
    expect(onSaveAsDatasetItem).not.toHaveBeenCalled();

    rerender(
      <TraceInFlight inFlight={false}>
        <FullTracePanel
          {...baseProps}
          spans={rootSpanFixture}

          onSaveAsDatasetItem={onSaveAsDatasetItem}
        />
      </TraceInFlight>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add to dataset' }));
    expect(onSaveAsDatasetItem).toHaveBeenCalledWith({ traceId: 'trace-1', rootSpanId: 'root' });
  });
});

describe('TracePanel, fully composed — trace summary description', () => {
  it('shows the start date, duration and entity right under the heading', () => {
    const onOpenAgent = vi.fn();
    // An agent run: the panel opens its agent through the host.
    const agentTrace = deepTraceFixture.map(span => (span.parentSpanId ? span : { ...span, entityType: 'agent' }));
    render(<FullTracePanel {...baseProps} spans={agentTrace} navigation={{ onOpenAgent }} />);

    expect(screen.getByLabelText(/^Started at /)).toBeTruthy();
    // 1s between the fixture's startedAt and endedAt.
    expect(screen.getAllByText('1s').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /weather-agent/ }));
    expect(onOpenAgent).toHaveBeenCalledWith('weather-agent');
  });

  it('renders the entity as plain text when the host does not navigate', () => {
    render(<FullTracePanel {...baseProps} spans={deepTraceFixture} />);

    expect(screen.queryByRole('button', { name: /weather-agent/ })).toBeNull();
    expect(screen.getAllByText(/weather-agent/).length).toBeGreaterThan(0);
  });

  it('no longer renders the old key-value metadata rows', () => {
    render(<FullTracePanel {...baseProps} />);

    expect(screen.queryByText('Status')).toBeNull();
    expect(screen.queryByText('Ended at')).toBeNull();
    expect(screen.queryByText('Trace input tokens')).toBeNull();
    expect(screen.queryByText('Trace est. cost')).toBeNull();
  });
});

describe('TracePanel, fully composed — trace error', () => {
  const failedSpans = [
    { ...rootSpanFixture[0], error: { name: 'AI_APICallError', message: 'Invalid reasoning effort' } },
  ];

  it("shows the root span's error without opening the span", () => {
    render(<FullTracePanel {...baseProps} spans={failedSpans} />);

    expect(screen.getByText('AI_APICallError')).toBeTruthy();
    expect(screen.getByText('Invalid reasoning effort')).toBeTruthy();
  });

  it('opens the failed span from the error', () => {
    const onSpanSelect = vi.fn();
    render(<FullTracePanel {...baseProps} spans={failedSpans} onSpanSelect={onSpanSelect} />);

    fireEvent.click(screen.getByRole('button', { name: 'View details' }));

    expect(onSpanSelect).toHaveBeenLastCalledWith('root');
  });

  it('shows no error when the trace succeeded', () => {
    render(<FullTracePanel {...baseProps} />);

    expect(screen.queryByRole('button', { name: 'View details' })).toBeNull();
  });
});

describe('TracePanel, fully composed — header metadata while loading', () => {
  it('holds the header metadata with a skeleton until the root span lands', () => {
    const { rerender } = render(
      <TraceInFlight inFlight>
        <FullTracePanel {...baseProps} spans={[]} />
      </TraceInFlight>,
    );

    expect(screen.getByRole('status', { name: 'Loading trace metadata' })).toBeDefined();

    rerender(
      <TraceInFlight inFlight={false}>
        <FullTracePanel {...baseProps} spans={rootSpanFixture} />
      </TraceInFlight>,
    );

    expect(screen.queryByRole('status', { name: 'Loading trace metadata' })).toBeNull();
    expect(screen.getByLabelText(/^Started at /)).toBeDefined();
  });
});

describe('TracePanel, fully composed — span selected from the URL', () => {
  describe('when the trace is still loading', () => {
    it('keeps the requested span instead of clearing it', () => {
      const { rerender } = render(
        <TraceInFlight inFlight>
          <FullTracePanel {...baseProps} spans={[]} initialSpanId="root" />
        </TraceInFlight>,
      );

      rerender(
        <TraceInFlight inFlight={false}>
          <FullTracePanel {...baseProps} spans={rootSpanFixture} initialSpanId="root" />
        </TraceInFlight>,
      );

      expect(isSelectedRow('agent run')).toBe(true);
    });

    it('scrolls the requested span into view once the timeline renders', () => {
      const { rerender } = render(
        <TraceInFlight inFlight>
          <FullTracePanel {...baseProps} spans={[]} initialSpanId="root" />
        </TraceInFlight>,
      );
      rerender(
        <TraceInFlight inFlight={false}>
          <FullTracePanel {...baseProps} spans={rootSpanFixture} initialSpanId="root" />
        </TraceInFlight>,
      );

      expect(scrollIntoView).toHaveBeenCalled();
    });

    it('scrolls a nested span into view once its parent expands', () => {
      const { rerender } = render(
        <TraceInFlight inFlight>
          <FullTracePanel {...baseProps} spans={[]} initialSpanId="child" />
        </TraceInFlight>,
      );
      rerender(
        <TraceInFlight inFlight={false}>
          <FullTracePanel {...baseProps} spans={nestedSpanFixture} initialSpanId="child" />
        </TraceInFlight>,
      );

      expect(scrollIntoView).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the spans do not hold the requested span', () => {
    it('keeps it open rather than dropping it from the host', () => {
      const onSpanSelect = vi.fn();
      render(<FullTracePanel {...baseProps} initialSpanId="span-does-not-exist" onSpanSelect={onSpanSelect} />);

      // It may sit on a page not loaded yet: the span detail, not the span list, says whether it exists.
      expect(onSpanSelect).not.toHaveBeenCalled();
    });
  });
});

describe('TracePanel, fully composed — the header', () => {
  it('names the trace by its first 6 id characters, with no ellipsis, in the side panel', () => {
    render(<FullTracePanel {...baseProps} traceId="0123456789abcdef0123" />);

    const heading = screen.getByRole('heading', { name: 'Trace 012345' });
    expect(heading.textContent).not.toContain('#');
    expect(screen.queryByText('0123456789abcdef0123')).toBeNull();
  });

  it('lays the side-panel header out as one row, with the trace actions in a toolbar under it', async () => {
    render(
      <FullTracePanel
        {...baseProps}
        spans={deepTraceFixture}
        traceId="0123456789abcdef0123"
        onPrevious={vi.fn()}
        onNext={vi.fn()}
        onEvaluateTrace={vi.fn()}
      />,
    );

    const heading = screen.getByRole('heading', { name: 'Trace 012345' });
    const copyId = within(heading).getByRole('button', { name: '012345' });
    expect(within(heading).queryByText('Trace', { selector: ':not(.sr-only)' })).toBeNull();
    expect(copyId.querySelector('[data-slot="button-icon"] svg')).not.toBeNull();

    fireEvent.focus(copyId);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Copy to clipboard');

    // Header row, in reading order: previous/next, trace id, then what ran, how it ended and the numbers, close last.
    const headerRow = heading.parentElement?.parentElement as HTMLElement;
    const ordered = [
      screen.getByRole('button', { name: /previous trace/i }),
      screen.getByRole('button', { name: /next trace/i }),
      copyId,
      screen.getByText('weather-agent'),
      screen.getByLabelText('Trace status'),
      screen.getByLabelText(/^Started at /),
      screen.getByRole('button', { name: 'Close trace' }),
    ];
    for (let i = 1; i < ordered.length; i++) {
      expect(headerRow.contains(ordered[i])).toBe(true);
      expect(ordered[i - 1].compareDocumentPosition(ordered[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.getAllByText('weather-agent')).toHaveLength(1);

    // Entity and status pills, the numbers beside them.
    const entityList = screen.getByText('weather-agent').closest('ul');
    expect(entityList?.contains(screen.getByLabelText('Trace status'))).toBe(true);
    expect(entityList?.contains(screen.getByLabelText(/^Started at /))).toBe(false);

    // The trace actions sit in the toolbar, after the header.
    const toolbar = screen.getByRole('toolbar', { name: 'Trace actions' });
    expect(headerRow.contains(toolbar)).toBe(false);
    expect(headerRow.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(toolbar).getByRole('button', { name: /score trace/i })).toBeTruthy();
    expect(within(toolbar).getByRole('button', { name: 'Download trace JSON' })).toBeTruthy();
  });

  it('drops the trace id, and every side-panel control, on the trace page', () => {
    render(<FullTracePanel {...baseProps} placement="trace-page" onPrevious={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'Trace Timeline' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Trace trace-' })).toBeNull();
    expect(screen.queryByRole('button', { name: /previous trace/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Download trace JSON' })).toBeTruthy();
  });

  it('shows the trace summary under the heading on the trace page too', () => {
    render(<FullTracePanel {...baseProps} spans={deepTraceFixture} placement="trace-page" />);

    expect(screen.getByLabelText('Trace status')).toBeTruthy();
    expect(screen.getByLabelText(/^Started at /)).toBeTruthy();
  });

  it('opens as a wide drawer by default and honours a caller-provided size', () => {
    render(<FullTracePanel {...baseProps} />);
    expect(screen.getByRole('dialog', { name: 'Trace trace-1' }).className).toContain('w-4/5');

    cleanup();

    render(<FullTracePanel {...baseProps} size="full" />);
    expect(screen.getByRole('dialog', { name: 'Trace trace-1' }).className).toContain('w-full');
  });

  it('renders the header slot inside the drawer above the trace header', () => {
    render(<FullTracePanel {...baseProps} headerSlot={<section>Feedback context</section>} />);

    const dialog = screen.getByRole('dialog', { name: 'Trace trace-1' });
    const slot = within(dialog).getByText('Feedback context');
    const heading = within(dialog).getByRole('heading', { name: 'Trace trace-' });
    expect(slot.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('offers trace-to-trace navigation as soon as either direction exists', () => {
    render(<FullTracePanel {...baseProps} onNext={vi.fn()} />);

    expect(screen.getByRole('button', { name: /next trace/i })).toBeTruthy();
  });

  it('offers no navigation when neither direction exists', () => {
    render(<FullTracePanel {...baseProps} />);

    expect(screen.queryByRole('button', { name: /next trace/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /previous trace/i })).toBeNull();
  });

  it('offers the trace page only when the host opens traces', () => {
    render(<FullTracePanel {...baseProps} />);

    expect(screen.queryByRole('button', { name: 'Open trace page' })).toBeNull();
  });

  it('opens the trace page through the host’s onOpenTrace', () => {
    const onOpenTrace = vi.fn();
    render(<FullTracePanel {...baseProps} navigation={{ onOpenTrace }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Open trace page' }));

    expect(onOpenTrace).toHaveBeenCalledWith('trace-1');
  });

  it('never opens the trace page from the trace page itself', () => {
    render(<FullTracePanel {...baseProps} placement="trace-page" navigation={{ onOpenTrace: vi.fn() }} />);

    expect(screen.queryByRole('button', { name: 'Open trace page' })).toBeNull();
  });
});

describe('TracePanel, fully composed — the body', () => {
  it('shows a tree-shaped placeholder while loading, rather than an empty trace', () => {
    render(
      <TraceInFlight inFlight>
        <FullTracePanel {...baseProps} spans={[]} />
      </TraceInFlight>,
    );

    expect(screen.getAllByRole('status', { name: 'Loading spans' }).length).toBeGreaterThan(0);
    expect(screen.queryByText('No spans found for this trace.')).toBeNull();
    expect(screen.queryByText('No spans match your search.')).toBeNull();
  });

  it('keeps a single search field while loading, so the header does not jump when spans land', () => {
    render(
      <TraceInFlight inFlight>
        <FullTracePanel {...baseProps} spans={[]} />
      </TraceInFlight>,
    );

    expect(screen.getAllByLabelText('Search spans')).toHaveLength(1);
    // The header owns the search; the tree placeholder is only span rows, not a second field.
    const [placeholder] = screen.getAllByRole('status', { name: 'Loading spans' });
    expect(within(placeholder).queryByLabelText('Search spans')).toBeNull();
  });

  it('holds back the side tabs until the spans land, so the first tab does not flip from Feedback to Messages', () => {
    const { rerender } = render(
      <TraceInFlight inFlight>
        <FullTracePanel {...baseProps} spans={[]} feedbackTabSlot={() => <p>feedback body</p>} />
      </TraceInFlight>,
    );

    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByText('feedback body')).toBeNull();

    rerender(
      <TraceInFlight inFlight={false}>
        <FullTracePanel
          {...baseProps}
          feedbackTabSlot={() => <p>feedback body</p>}
          messagesPanelSlot={<p>messages body</p>}
        />
      </TraceInFlight>,
    );

    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Messages', 'Feedback']);
    expect(screen.getByText('messages body')).toBeTruthy();
  });

  it('says a settled trace has no spans', () => {
    render(<FullTracePanel {...baseProps} spans={[]} />);

    expect(screen.getByText('No spans found for this trace.')).toBeTruthy();
  });

  it('says the same when the spans never arrived at all', () => {
    render(<FullTracePanel {...baseProps} spans={undefined} />);

    expect(screen.getByText('No spans found for this trace.')).toBeTruthy();
  });
});

describe('TracePanel, fully composed — the actions row', () => {
  it('explains where the missing actions live, when asked to', () => {
    render(<FullTracePanel {...baseProps} />);

    expect(screen.getByText(/available in Mastra Studio/)).toBeTruthy();
  });

  it('stays quiet about them when the caller asks it to', () => {
    render(<FullTracePanel {...baseProps} showUnavailableFeaturesMsg={false} />);

    expect(screen.queryByText(/available in Mastra Studio/)).toBeNull();
  });

  it('drops the explanation as soon as any one action is available', () => {
    render(<FullTracePanel {...baseProps} onEvaluateTrace={vi.fn()} />);

    expect(screen.queryByText(/available in Mastra Studio/)).toBeNull();
    expect(screen.getByRole('button', { name: /score trace/i })).toBeTruthy();
  });

  it('keeps Score trace on the trace page, without the explanation', () => {
    render(<FullTracePanel {...baseProps} placement="trace-page" onEvaluateTrace={vi.fn()} />);

    expect(screen.getByRole('button', { name: /score trace/i })).toBeTruthy();
    expect(screen.queryByText(/available in Mastra Studio/)).toBeNull();
  });

  it('saves the dataset item against the root span it found', () => {
    const onSaveAsDatasetItem = vi.fn();
    render(<FullTracePanel {...baseProps} onSaveAsDatasetItem={onSaveAsDatasetItem} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add to dataset' }));

    expect(onSaveAsDatasetItem).toHaveBeenCalledWith({ traceId: 'trace-1', rootSpanId: 'root' });
  });

  it('reports the evaluation request with no arguments of its own', () => {
    const onEvaluateTrace = vi.fn();
    render(<FullTracePanel {...baseProps} onEvaluateTrace={onEvaluateTrace} />);

    fireEvent.click(screen.getByRole('button', { name: /score trace/i }));

    expect(onEvaluateTrace).toHaveBeenCalledTimes(1);
  });
});

describe('TracePanel, fully composed — span selection', () => {
  describe('when no host holds the selection', () => {
    it('selects the clicked span itself', () => {
      render(<FullTracePanel {...baseProps} />);

      fireEvent.click(screen.getByText('agent run'));

      expect(isSelectedRow('agent run')).toBe(true);
    });
  });

  it('toggles a span off when it is clicked again', () => {
    const onSpanSelect = vi.fn();
    render(<SelectionHost {...baseProps} onSpanSelect={onSpanSelect} />);

    const span = screen.getByText('agent run');
    fireEvent.click(span);
    expect(onSpanSelect).toHaveBeenLastCalledWith('root');

    fireEvent.click(span);
    expect(onSpanSelect).toHaveBeenLastCalledWith(undefined);
  });

  it('clears the selection the moment the requested span is taken away', () => {
    const { rerender } = render(<FullTracePanel {...baseProps} initialSpanId="root" />);

    rerender(<FullTracePanel {...baseProps} initialSpanId={undefined} />);

    expect(isSelectedRow('agent run')).toBe(false);
  });

  it('holds a requested span while the trace is still loading', () => {
    const onSpanSelect = vi.fn();
    render(
      <TraceInFlight inFlight>
        <FullTracePanel {...baseProps} spans={[]} initialSpanId="span-1" onSpanSelect={onSpanSelect} />
      </TraceInFlight>,
    );

    // An in-flight fetch must not wipe a selection the URL asked for.
    expect(onSpanSelect).not.toHaveBeenCalled();
  });
});

describe('TracePanel, fully composed — an anchored subtrace', () => {
  it.each([
    ['treats the anchor span as the root the panel is describing', 'child', 'child'],
    ['still names an anchored root span even when the anchor is the trace root', 'root', 'root'],
  ] as const)('%s', (_title, value, rootSpanId) => {
    const onSaveAsDatasetItem = vi.fn();
    render(
      <FullTracePanel
        {...baseProps}
        spans={nestedSpanFixture}
        anchorSpanId={value}
        onSaveAsDatasetItem={onSaveAsDatasetItem}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add to dataset' }));

    expect(onSaveAsDatasetItem).toHaveBeenCalledWith({ traceId: 'trace-1', rootSpanId });
  });

  it('falls back to the span with no parent when there is no anchor', () => {
    const onSaveAsDatasetItem = vi.fn();
    render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} onSaveAsDatasetItem={onSaveAsDatasetItem} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add to dataset' }));

    expect(onSaveAsDatasetItem).toHaveBeenCalledWith({ traceId: 'trace-1', rootSpanId: 'root' });
  });
});

describe('TracePanel, fully composed — downloading the trace', () => {
  describe('when the reader asks for the JSON', () => {
    it('hands the trace id to the host, which loads and saves it', () => {
      const onDownloadTrace = vi.fn(() => Promise.resolve());
      render(<FullTracePanel {...baseProps} onDownloadTrace={onDownloadTrace} />);

      fireEvent.click(screen.getByRole('button', { name: 'Download trace JSON' }));

      expect(onDownloadTrace).toHaveBeenCalledWith('trace-1');
    });
  });

  describe('when the host is still downloading', () => {
    it('refuses a second download', async () => {
      const onDownloadTrace = vi.fn(() => new Promise<never>(() => {}));
      render(<FullTracePanel {...baseProps} onDownloadTrace={onDownloadTrace} />);

      fireEvent.click(screen.getByRole('button', { name: 'Download trace JSON' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Download trace JSON', busy: true }));

      expect(onDownloadTrace).toHaveBeenCalledTimes(1);
    });
  });
});

describe('TracePanel, fully composed — what the timeline shows as selected', () => {
  /** The timeline marks the selected span's own row; nothing else carries it. */
  const isMarked = (name: string) =>
    screen.getByLabelText(`View details for span ${name}`).getAttribute('aria-selected') === 'true';

  it('marks the span the URL asked for', () => {
    render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} initialSpanId="child" />);

    expect(isMarked('weather tool')).toBe(true);
    expect(isMarked('agent run')).toBe(false);
  });

  it('marks nothing when the URL asked for a span the trace does not have', () => {
    render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} initialSpanId="ghost" />);

    expect(isMarked('weather tool')).toBe(false);
    expect(isMarked('agent run')).toBe(false);
  });

  it('drops the mark when the URL stops asking for a span', () => {
    const { rerender } = render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} initialSpanId="child" />);
    expect(isMarked('weather tool')).toBe(true);

    rerender(<FullTracePanel {...baseProps} spans={nestedSpanFixture} initialSpanId={undefined} />);

    expect(isMarked('weather tool')).toBe(false);
  });
});

describe('TracePanel, fully composed — without the optional callbacks', () => {
  it('clears a missing span without a listener to tell', () => {
    expect(() =>
      render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} initialSpanId="ghost" />),
    ).not.toThrow();
  });

  it('selects a span without a listener to tell', () => {
    render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} />);

    expect(() => fireEvent.click(screen.getByText('weather tool'))).not.toThrow();
  });
});

describe('TracePanel, fully composed — an anchor the trace does not have', () => {
  it('shows no trace summary rather than reaching into a span that is not there', () => {
    render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} anchorSpanId="ghost" />);

    // No root span to describe, so the summary rows are left out entirely.
    expect(screen.queryByLabelText(/^Started at /)).toBeNull();
    expect(screen.getByText('agent run')).toBeTruthy();
  });

  it('offers no dataset save without a root span, like Score trace', () => {
    const onSaveAsDatasetItem = vi.fn();
    render(
      <FullTracePanel
        {...baseProps}
        spans={nestedSpanFixture}
        anchorSpanId="ghost"
        onSaveAsDatasetItem={onSaveAsDatasetItem}
      />,
    );

    const addToDataset = screen.getByRole('button', { name: 'Add to dataset' });
    expect(addToDataset).toHaveProperty('disabled', true);
    fireEvent.click(addToDataset);

    expect(onSaveAsDatasetItem).not.toHaveBeenCalled();
  });

  it('copes with an anchor while the spans have not arrived', () => {
    expect(() => render(<FullTracePanel {...baseProps} spans={undefined} anchorSpanId="child" />)).not.toThrow();
    expect(screen.getByText('No spans found for this trace.')).toBeTruthy();
  });
});

describe('TracePanel, fully composed — following the spans it is given', () => {
  it('re-reads the root span when the trace changes under it', () => {
    const onSaveAsDatasetItem = vi.fn();
    const { rerender } = render(
      <FullTracePanel {...baseProps} spans={rootSpanFixture} onSaveAsDatasetItem={onSaveAsDatasetItem} />,
    );

    const otherRoot = [{ ...rootSpanFixture[0], spanId: 'other-root' }];
    rerender(<FullTracePanel {...baseProps} spans={otherRoot} onSaveAsDatasetItem={onSaveAsDatasetItem} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add to dataset' }));

    expect(onSaveAsDatasetItem).toHaveBeenCalledWith({ traceId: 'trace-1', rootSpanId: 'other-root' });
  });

  it('re-reads the root span when the anchor changes under it', () => {
    const onSaveAsDatasetItem = vi.fn();
    const { rerender } = render(
      <FullTracePanel
        {...baseProps}
        spans={nestedSpanFixture}
        anchorSpanId="root"
        onSaveAsDatasetItem={onSaveAsDatasetItem}
      />,
    );

    rerender(
      <FullTracePanel
        {...baseProps}
        spans={nestedSpanFixture}
        anchorSpanId="child"
        onSaveAsDatasetItem={onSaveAsDatasetItem}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add to dataset' }));

    expect(onSaveAsDatasetItem).toHaveBeenCalledWith({ traceId: 'trace-1', rootSpanId: 'child' });
  });

  it('picks the span with no parent, wherever it sits in the list', () => {
    const onSaveAsDatasetItem = vi.fn();
    render(
      <FullTracePanel
        {...baseProps}
        spans={[...nestedSpanFixture].reverse()}
        onSaveAsDatasetItem={onSaveAsDatasetItem}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add to dataset' }));

    expect(onSaveAsDatasetItem).toHaveBeenCalledWith({ traceId: 'trace-1', rootSpanId: 'root' });
  });
});

describe('TracePanel, fully composed — following the URL to another span', () => {
  const isMarked = (name: string) =>
    screen.getByLabelText(`View details for span ${name}`).getAttribute('aria-selected') === 'true';

  it('moves the mark when the URL names a different span', () => {
    const { rerender } = render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} initialSpanId="root" />);
    expect(isMarked('agent run')).toBe(true);

    rerender(<FullTracePanel {...baseProps} spans={nestedSpanFixture} initialSpanId="child" />);

    expect(isMarked('weather tool')).toBe(true);
    expect(isMarked('agent run')).toBe(false);
  });

  it('clears the mark when the URL names a span the trace lost', () => {
    const { rerender } = render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} initialSpanId="child" />);
    expect(isMarked('weather tool')).toBe(true);

    rerender(<FullTracePanel {...baseProps} spans={nestedSpanFixture} initialSpanId="ghost" />);

    expect(isMarked('weather tool')).toBe(false);
    expect(isMarked('agent run')).toBe(false);
  });
});

describe('TracePanel, fully composed — messages column', () => {
  const messages = <div data-testid="messages-panel">messages here</div>;
  const spanDetail = <div data-testid="span-detail">span content</div>;
  const columns = () => document.body.querySelector('[data-trace-columns]') as HTMLElement;
  const precedes = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  describe('given a messages slot', () => {
    it('renders the side column beside the span tree', () => {
      render(<FullTracePanel {...baseProps} messagesPanelSlot={messages} />);

      const messagesPanel = screen.getByTestId('messages-panel');
      expect(precedes(messagesPanel, screen.getByText('agent run'))).toBe(true);
      expect(columns().contains(messagesPanel)).toBe(true);
      expect(within(columns()).getAllByRole('separator', { hidden: true })).toHaveLength(1);
    });

    it('orders the columns messages → trace → span', () => {
      render(
        <FullTracePanel {...baseProps} initialSpanId="root" messagesPanelSlot={messages} spanPanelSlot={spanDetail} />,
      );

      const trace = screen.getByText('agent run');
      expect(precedes(screen.getByTestId('messages-panel'), trace)).toBe(true);
      expect(precedes(trace, screen.getByTestId('span-detail'))).toBe(true);
      expect(within(columns()).getAllByRole('separator', { hidden: true })).toHaveLength(2);
    });

    it('keeps the side column while the timeline view is active', () => {
      render(<FullTracePanel {...baseProps} messagesPanelSlot={messages} />);

      fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));
      expect(screen.getByTestId('messages-panel')).not.toBeNull();
    });
  });

  it('fades timeline spans that are not featured', () => {
    const rootSpan = nestedSpanFixture[0];
    if (!rootSpan) throw new Error('fixture must have a root span');

    render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} featuredSpanIds={[rootSpan.spanId]} />);

    const rows = screen.getAllByLabelText(/^View details for span/);
    expect(rows.length).toBeGreaterThan(1);
    const [featured, ...others] = rows;
    expect(featured?.className).not.toContain('opacity-30');
    others.forEach(row => expect(row.className).toContain('opacity-30'));
  });

  describe('given a span panel slot', () => {
    it('orders the columns trace → span', () => {
      render(<FullTracePanel {...baseProps} initialSpanId="root" spanPanelSlot={spanDetail} />);

      const trace = screen.getByText('agent run');
      const span = screen.getByTestId('span-detail');
      expect(precedes(trace, span)).toBe(true);
      expect(within(columns()).getAllByRole('separator', { hidden: true })).toHaveLength(1);
    });
  });

  describe('given no messages slot', () => {
    it('renders the span tree alone', () => {
      render(<FullTracePanel {...baseProps} />);

      expect(screen.queryByTestId('messages-panel')).toBeNull();
      expect(document.body.querySelector('[data-trace-side-column]')).toBeNull();
      expect(within(columns()).queryAllByRole('separator', { hidden: true })).toHaveLength(0);
    });
  });
});

describe('TracePanel, fully composed — timeline view', () => {
  it('offers a tree/timeline toggle next to the search field instead of Spans/Timeline tabs', () => {
    render(<FullTracePanel {...baseProps} />);

    expect(screen.queryByRole('tab', { name: 'Spans' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Timeline' })).toBeNull();
    const toolbar = screen.getByRole('searchbox', { name: 'Search spans' }).parentElement;
    expect(toolbar?.contains(screen.getByRole('group', { name: 'Span view' }))).toBe(true);
    expect(screen.getByRole('button', { name: 'Span tree' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Timeline' }).getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));
    expect(screen.getByRole('button', { name: 'Timeline' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Span tree' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByLabelText('Trace time axis')).toBeTruthy();
  });

  it('follows a controlled spanView and reports picks to the consumer', () => {
    const onSpanViewChange = vi.fn();
    render(
      <FullTracePanel
        {...baseProps}
        spans={nestedSpanFixture}
        spanView="timeline"
        onSpanViewChange={onSpanViewChange}
      />,
    );

    expect(screen.getByLabelText('Trace time axis')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Span tree' }));
    expect(onSpanViewChange).toHaveBeenCalledWith('tree');
    expect(screen.getByLabelText('Trace time axis')).toBeTruthy();
  });

  it('shows the spans as bars on a shared time axis', () => {
    render(<FullTracePanel {...baseProps} spans={nestedSpanFixture} />);

    expect(screen.queryByLabelText('Trace time axis')).toBeNull();
    const treeRows = screen.getAllByLabelText(/^View details for span/).map(row => row.getAttribute('aria-label'));

    fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));

    expect(screen.getByLabelText('Trace time axis')).toBeTruthy();
    const timelineRows = screen.getAllByLabelText(/^View details for span/).map(row => row.getAttribute('aria-label'));
    expect(timelineRows).toEqual(treeRows);
  });

  it('shares span selection between the timeline and tree views', () => {
    const onSpanSelect = vi.fn();
    render(<SelectionHost {...baseProps} spans={nestedSpanFixture} onSpanSelect={onSpanSelect} />);

    fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));
    fireEvent.click(within(screen.getByLabelText('View details for span weather tool')).getByRole('button'));
    expect(onSpanSelect).toHaveBeenLastCalledWith('child');

    fireEvent.click(screen.getByRole('button', { name: 'Span tree' }));
    expect(screen.getByLabelText('View details for span weather tool').getAttribute('aria-selected')).toBe('true');
  });
});

describe('TracePanel, fully composed — side column views', () => {
  const sideColumn = () => document.body.querySelector('[data-trace-side-column]');
  const sideTabs = () => within(sideColumn() as HTMLElement).getAllByRole('tab');
  const pickView = (name: RegExp) => {
    fireEvent.click(within(sideColumn() as HTMLElement).getByRole('tab', { name }));
  };
  it('keeps every tab in the side column, under a bordered header, whatever slots are provided', () => {
    render(
      <FullTracePanel
        {...baseProps}
        messagesPanelSlot={<div data-testid="messages-panel">messages</div>}
        feedbackTabSlot={() => <div>trace feedback here</div>}
      />,
    );

    const tabs = screen.getAllByRole('tab');
    expect(tabs.every(tab => sideColumn()?.contains(tab))).toBe(true);
    const bordered = tabs[0]?.closest('.border-b');
    expect(bordered).not.toBeNull();
    expect(sideColumn()?.contains(bordered ?? null)).toBe(true);
  });

  it('renders no side column when no slot is provided', () => {
    render(<FullTracePanel {...baseProps} />);

    expect(sideColumn()).toBeNull();
  });

  describe('given only a feedback slot', () => {
    it('shows the feedback — with the trace id and no span id — under a "Feedback" tab carrying the badge', () => {
      const feedbackTabSlot = vi.fn(({ traceId }: { traceId: string }) => <div>feedback for {traceId}</div>);
      render(
        <FullTracePanel
          {...baseProps}
          feedbackTabSlot={feedbackTabSlot}
          feedbackTabBadge={<span data-testid="feedback-badge" />}
        />,
      );

      expect(feedbackTabSlot).toHaveBeenCalledWith({ traceId: 'trace-1' });
      expect(screen.getByText('feedback for trace-1')).toBeTruthy();
      const tab = within(sideColumn() as HTMLElement).getByRole('tab', { name: /^feedback/i });
      expect(within(tab).getByTestId('feedback-badge')).toBeTruthy();
    });
  });

  describe('given messages and feedback slots', () => {
    const renderAll = () =>
      render(
        <FullTracePanel
          {...baseProps}
          messagesPanelSlot={<div data-testid="messages-panel">messages</div>}
          feedbackTabSlot={() => <div>trace feedback here</div>}
        />,
      );

    it('starts on Messages and offers the views as tabs in the column header', () => {
      renderAll();

      expect(screen.getByTestId('messages-panel')).toBeTruthy();
      expect(screen.queryByText('trace feedback here')).toBeNull();
      expect(sideTabs().map(tab => tab.textContent)).toEqual(['Messages', 'Feedback']);
      expect(
        within(sideColumn() as HTMLElement)
          .getByRole('tab', { name: 'Messages' })
          .getAttribute('aria-selected'),
      ).toBe('true');
    });

    it('swaps the column body when another view is picked, keeping the span tree in place', () => {
      renderAll();

      pickView(/^feedback/i);
      expect(within(sideColumn() as HTMLElement).getByText('trace feedback here')).toBeTruthy();
      expect(screen.queryByTestId('messages-panel')).toBeNull();
      expect(screen.getByText('agent run')).toBeTruthy();
    });
  });

  describe('given a controlled side view', () => {
    it('shows the requested view and reports a pick to the consumer', () => {
      const onSideViewChange = vi.fn();
      render(
        <FullTracePanel
          {...baseProps}
          messagesPanelSlot={<div data-testid="messages-panel">messages</div>}
          feedbackTabSlot={() => <div>trace feedback here</div>}
          sideView="feedback"
          onSideViewChange={onSideViewChange}
        />,
      );

      expect(screen.getByText('trace feedback here')).toBeTruthy();
      expect(screen.queryByTestId('messages-panel')).toBeNull();

      pickView(/^messages/i);
      expect(onSideViewChange).toHaveBeenCalledWith('messages');
    });
  });
});

describe('TracePanel, fully composed — scores popover', () => {
  const scoresTrigger = () =>
    within(screen.getByRole('toolbar', { name: 'Trace actions' })).getByRole('button', { name: /^scores/i });

  it('offers the scores from the toolbar with their count, not as a side column tab', () => {
    render(
      <FullTracePanel
        {...baseProps}
        scoresSlot={() => <div>trace scores here</div>}
        scoresCount={3}
        feedbackTabSlot={() => <div>feedback</div>}
      />,
    );

    expect(scoresTrigger().textContent).toBe('Scores3');
    expect(
      within(document.body.querySelector('[data-trace-side-column]') as HTMLElement).queryByRole('tab', {
        name: /^scores/i,
      }),
    ).toBeNull();
  });

  it('loads the scores only once the reader opens the popover, for the trace and its root span', async () => {
    const scoresSlot = vi.fn(({ traceId, rootSpanId }: { traceId: string; rootSpanId: string | undefined }) => (
      <div>
        scores for {traceId}/{rootSpanId}
      </div>
    ));
    render(<FullTracePanel {...baseProps} scoresSlot={scoresSlot} />);

    expect(screen.queryByText('scores for trace-1/root')).toBeNull();

    await userEvent.click(scoresTrigger());

    expect(await screen.findByText('scores for trace-1/root')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Scores' })).toBeTruthy();
  });

  it('starts a score from the popover header', async () => {
    const onEvaluateTrace = vi.fn();
    render(
      <FullTracePanel
        {...baseProps}
        scoresSlot={() => <div>trace scores here</div>}
        onEvaluateTrace={onEvaluateTrace}
      />,
    );

    await userEvent.click(scoresTrigger());
    await userEvent.click(await screen.findByRole('button', { name: /score trace/i }));

    expect(onEvaluateTrace).toHaveBeenCalledTimes(1);
  });

  it('waits for the root span before opening', () => {
    render(
      <TraceInFlight inFlight>
        <FullTracePanel {...baseProps} spans={[]} scoresSlot={() => <div>trace scores here</div>} />
      </TraceInFlight>,
    );

    expect(scoresTrigger()).toHaveProperty('disabled', true);
  });
});

describe('TracePanel, fully composed — span search', () => {
  const searchField = () => screen.getByRole('searchbox', { name: /search spans/i }) as HTMLInputElement;

  const typeSearch = (value: string) => {
    fireEvent.change(searchField(), { target: { value } });
  };

  // Reads the timeline rows in DOM order, so a test can assert both which spans
  // survived the filter and that a parent still precedes its child.
  const visibleSpanNames = () =>
    Array.from(document.querySelectorAll('[aria-label^="View details for span "]')).map(node =>
      (node.getAttribute('aria-label') ?? '').replace('View details for span ', ''),
    );

  it('renders the search field when the trace has spans', () => {
    render(<FullTracePanel {...baseProps} spans={deepTraceFixture} />);

    expect(searchField()).toBeTruthy();
  });

  it('keeps the search field above a trace with no spans: the main column only lays its parts out', () => {
    render(<FullTracePanel {...baseProps} spans={[]} />);

    expect(searchField()).toBeTruthy();
  });

  const renderDeep = (props: Partial<FullTracePanelProps> = {}) =>
    render(<FullTracePanel {...baseProps} spans={deepTraceFixture} {...props} />);

  const allNames = [
    'agent run',
    'llm generation',
    'weather tool',
    'http fetch',
    'memory lookup',
    'workflow run',
    'step normalize',
    'llm generation',
  ];

  const weatherBranch = ['agent run', 'llm generation', 'weather tool', 'http fetch'];

  it.each([
    ['keeps the whole ancestor chain when a leaf matches by name', 'http fetch'],
    ['keeps the ancestor chain when a leaf matches on its input preview only', 'api.weather.test'],
    ['keeps both the ancestors and the subtree of a matching middle span', 'weather tool'],
    ['expands the subtree of a middle span matched on metadata only', 'Lyon'],
    ['matches case-insensitively', 'WEATHER TOOL'],
  ] as const)('%s', async (_title, input) => {
    renderDeep();

    typeSearch(input);

    await waitFor(() => expect(visibleSpanNames()).toEqual(weatherBranch));
  });

  it('matches on a nested metadata value, which no fixed field list reaches', async () => {
    renderDeep();

    typeSearch('pgvector');

    await waitFor(() => expect(visibleSpanNames()).toEqual(['agent run', 'llm generation', 'memory lookup']));
  });

  it('matches on a metadata key, so a payload shape is searchable', async () => {
    renderDeep();

    typeSearch('vendor');

    await waitFor(() => expect(visibleSpanNames()).toEqual(['agent run', 'llm generation', 'memory lookup']));
  });

  it('renders the same branch when the trace arrives newest-first', async () => {
    // The trace list API defaults to `direction: 'DESC'`. The hierarchy
    // formatter re-sorts by `startedAt`, so the rows must come out identical.
    renderDeep({ spans: [...deepTraceFixture].reverse() });

    typeSearch('weather tool');

    await waitFor(() => expect(visibleSpanNames()).toEqual(weatherBranch));
  });

  it.each([
    ['keeps the entire trace when the root matches', 'agent run'],
    ['treats a whitespace-only query as empty', '   '],
  ] as const)('%s', async (_title, input) => {
    renderDeep();

    typeSearch(input);

    await waitFor(() => expect(visibleSpanNames()).toEqual(allNames));
  });

  it('keeps both ancestor chains when a query matches spans on two branches', async () => {
    renderDeep();

    typeSearch('llm generation');

    await waitFor(() =>
      expect(visibleSpanNames()).toEqual([
        'agent run',
        'llm generation',
        'weather tool',
        'http fetch',
        'memory lookup',
        'workflow run',
        'llm generation',
      ]),
    );
  });

  it('matches on span type', async () => {
    renderDeep();

    typeSearch('memory_operation');

    await waitFor(() => expect(visibleSpanNames()).toEqual(['agent run', 'llm generation', 'memory lookup']));
  });

  it('matches on spanId', async () => {
    renderDeep();

    typeSearch('step-1');

    await waitFor(() => expect(visibleSpanNames()).toEqual(['agent run', 'workflow run', 'step normalize']));
  });

  it('keeps the search field mounted when nothing matches', async () => {
    renderDeep();

    typeSearch('zzz-nothing');

    await waitFor(() => expect(screen.getByText(/no spans match your search/i)).toBeTruthy());
    expect(visibleSpanNames()).toEqual([]);
    // The field must survive a zero-result query, or the user could never undo it.
    expect(searchField().value).toBe('zzz-nothing');
  });

  it('names a span type when its icon is hovered, instead of listing every type in a legend', async () => {
    renderDeep();

    expect(screen.queryByText('Tool')).toBeNull();

    const toolRow = await screen.findByLabelText('View details for span weather tool');
    const badge = toolRow.querySelector<HTMLElement>('[data-slot="span-type-badge"]');
    if (!badge) throw new Error('tool row has no span type badge');
    await userEvent.hover(badge);

    expect(await screen.findByRole('tooltip', { name: 'Tool' })).toBeTruthy();
  });

  it('restores the full trace when the query is cleared', async () => {
    renderDeep();

    typeSearch('http fetch');
    await waitFor(() => expect(visibleSpanNames()).toEqual(weatherBranch));

    fireEvent.click(screen.getByRole('button', { name: /clear search/i }));

    await waitFor(() => expect(visibleSpanNames()).toEqual(allNames));
    expect(searchField().value).toBe('');
  });

  it('keeps the trace header on the unfiltered root while a query is active', async () => {
    renderDeep();

    // A zero-result query empties the filtered list entirely, so the header can
    // only still name the root if it reads the unfiltered spans.
    typeSearch('zzz-nothing');

    await waitFor(() => expect(visibleSpanNames()).toEqual([]));
    expect(screen.getAllByText(/weather-agent/i).length).toBeGreaterThan(0);
  });

  it('keeps the anchor span as the displayed root when filtering a branch subtree', async () => {
    // A branch subtree is what `getBranch` returns: the anchor plus its
    // descendants, without the trace root.
    const branch = deepTraceFixture.filter(span => ['gen-1', 'tool-1', 'http-1', 'mem-1'].includes(span.spanId));
    render(<FullTracePanel {...baseProps} spans={branch} anchorSpanId="gen-1" />);

    typeSearch('Lyon');

    await waitFor(() => expect(visibleSpanNames()).toEqual(['llm generation', 'weather tool', 'http fetch']));
  });
});
