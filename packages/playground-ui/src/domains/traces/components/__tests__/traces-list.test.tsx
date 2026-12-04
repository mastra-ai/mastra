// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, assert, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_TRACE_COLUMN_PREFERENCES } from '../../trace-list-columns';
import { TraceErrorDetails, TraceErrorDetailsError, TraceErrorDetailsSkeleton } from '../trace-error-details';
import { TracesList, traceListColumns } from '../traces-list';
import type { TracesListColumn } from '../traces-list';
import type { TracesListViewTrace } from '../traces-list/traces-list-types';
import { ComposedTracesList } from './composed-traces-list';
import {
  FAILED_SPAN_ID,
  FAILED_TRACE_ID,
  errorPreview,
  failedSpanDetail,
  fullErrorMessage,
} from './fixtures/trace-error-cell';
import { DataList, TracesDataList } from '@/ds/components/DataList';

// jsdom implements neither ResizeObserver nor element layout; without both the
// virtualizer sees a zero-height scroll container and renders no rows. The stub
// reports a fixed viewport size for every observed element so rows materialize.
beforeAll(() => {
  class ResizeObserverStub {
    callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }
    observe(target: Element) {
      this.callback(
        [
          {
            target,
            contentRect: new DOMRect(0, 0, 800, 600),
            borderBoxSize: [{ inlineSize: 800, blockSize: 600 }],
            contentBoxSize: [{ inlineSize: 800, blockSize: 600 }],
            devicePixelContentBoxSize: [{ inlineSize: 800, blockSize: 600 }],
          },
        ],
        this,
      );
    }
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = ResizeObserverStub;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
  // The virtualizer sizes its scroll container from clientWidth/clientHeight.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  // Base UI waits for the menu's exit animations; jsdom has no Web Animations API.
  Element.prototype.getAnimations ??= () => [];
});

const timestamp = new Date('2026-06-10T00:00:00.000Z');

function makeTrace(
  overrides: Partial<TracesListViewTrace> & Pick<TracesListViewTrace, 'traceId'>,
): TracesListViewTrace {
  return {
    name: `run ${overrides.traceId}`,
    createdAt: timestamp,
    startedAt: timestamp,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function headerTexts(container: HTMLElement): (string | null)[] {
  const top = container.querySelector('.data-list-top');
  assert(top);
  return Array.from(top.children).map(cell => cell.textContent);
}

describe('TracesList columns', () => {
  describe('when no column preferences are provided', () => {
    it('renders the default headers in order with the matching grid', () => {
      const { container } = render(<ComposedTracesList traces={[]} onTraceClick={vi.fn()} />);

      const grid = container.querySelector<HTMLElement>('[style*="grid-template-columns"]');
      const top = container.querySelector('.data-list-top');
      assert(grid);
      assert(top);
      const headers = Array.from(top.children).map(cell => cell.textContent);
      expect(headers).toEqual([
        'Start',
        'Primitive type',
        'Primitive name',
        'Input',
        'Output',
        'Outcome',
        'Stop reason',
        'Duration',
        'Est. cost',
      ]);
      expect(screen.queryByText('Created')).toBeNull();
      expect(screen.queryByText('Entity')).toBeNull();
      expect(grid.style.gridTemplateColumns).toBe(
        '11rem 7rem 14rem minmax(8rem,1fr) minmax(8rem,1fr) 7rem 9rem 7rem 8rem',
      );
    });
  });

  describe('when optional and metadata columns are selected', () => {
    it('renders every selected header in the matching grid', () => {
      const { container } = render(
        <ComposedTracesList
          traces={[]}
          columnPreferences={{
            visibleColumns: ['duration', 'inputTokens', 'outputTokens', 'estimatedCost'],
            customColumns: [],
            metadataKeys: ['tenantId'],
          }}
          onTraceClick={vi.fn()}
        />,
      );

      expect(screen.queryByText('Input')).toBeNull();
      expect(screen.queryByText('Primitive type')).toBeNull();
      expect(screen.getByText('Duration')).toBeTruthy();
      expect(screen.getByText('Input tokens')).toBeTruthy();
      expect(screen.getByText('Output tokens')).toBeTruthy();
      expect(screen.getByText('Est. cost')).toBeTruthy();
      expect(screen.getByText('tenantId')).toBeTruthy();

      const grid = container.querySelector<HTMLElement>('[style*="grid-template-columns"]');
      assert(grid);
      expect(grid.style.gridTemplateColumns).toBe(
        '11rem minmax(8rem,1fr) 7rem 9rem 7rem 8rem 8rem 8rem minmax(8rem,14rem)',
      );
    });
  });
});

describe('TracesList — status column', () => {
  // Outcome is followed only by Stop reason when the trailing optional columns are hidden.
  const statusLast = { visibleColumns: [], customColumns: [], metadataKeys: [] } as const;

  it('renders the computed status carried by lightweight rows', () => {
    render(
      <ComposedTracesList
        columnPreferences={statusLast}
        traces={[
          makeTrace({ traceId: 'trace-failed', status: 'error', endedAt: timestamp }),
          makeTrace({ traceId: 'trace-succeeded', status: 'success', endedAt: timestamp }),
          makeTrace({ traceId: 'trace-running', status: 'running' }),
        ]}
        onTraceClick={vi.fn()}
      />,
    );

    const statuses = screen.getAllByRole('button').map(row => row.children[row.children.length - 2]?.textContent);
    expect(statuses).toEqual(['ERR', 'OK', 'RUN']);
  });

  it('renders a dash when a row carries no status', () => {
    render(
      <ComposedTracesList
        columnPreferences={statusLast}
        traces={[makeTrace({ traceId: 'trace-unknown' })]}
        onTraceClick={vi.fn()}
      />,
    );

    const statuses = screen.getAllByRole('button').map(row => row.children[row.children.length - 2]?.textContent);
    expect(statuses).toEqual(['-']);
  });
});

describe('TracesList — outcome column', () => {
  const outcomeLast = { visibleColumns: [], customColumns: [], metadataKeys: [] } as const;
  // Outcome and Stop reason are the last two cells when no optional columns follow them.
  const cellFromEnd = (traceName: string, fromEnd: number) => {
    const cells = screen.getByRole('button', { name: new RegExp(traceName) }).children;
    const cell = cells[cells.length - 1 - fromEnd];
    assert(cell instanceof HTMLElement);
    return cell;
  };
  const outcomeCell = (traceName: string) => cellFromEnd(traceName, 1);
  const stopReasonCell = (traceName: string) => cellFromEnd(traceName, 0);

  it('shows the outcome and the stop reason in their own columns', () => {
    render(
      <ComposedTracesList
        columnPreferences={outcomeLast}
        traces={[makeTrace({ traceId: 'limited', status: 'success', outcome: 'limit', stopReason: 'max_steps' })]}
        onTraceClick={vi.fn()}
      />,
    );

    expect(outcomeCell('run limited').textContent).toBe('Limit');
    expect(stopReasonCell('run limited').textContent).toBe('max_steps');
  });

  it('shows only the badge when no stop reason was recorded', () => {
    render(
      <ComposedTracesList
        columnPreferences={outcomeLast}
        traces={[makeTrace({ traceId: 'ok', status: 'success', outcome: 'success' })]}
        onTraceClick={vi.fn()}
      />,
    );

    expect(outcomeCell('run ok').textContent).toBe('OK');
    expect(stopReasonCell('run ok').textContent).toBe('');
    expect(screen.getByRole('button', { name: /run ok/ }).querySelector('[data-base-ui-tooltip-trigger]')).toBeNull();
  });

  it('lists the stop reason context when hovering the stop reason', async () => {
    const user = userEvent.setup();
    render(
      <ComposedTracesList
        columnPreferences={outcomeLast}
        traces={[
          makeTrace({
            traceId: 'limited',
            outcome: 'limit',
            stopReason: 'max_steps',
            stopReasonContext: { limit: 5, scope: 'agent' },
          }),
        ]}
        onTraceClick={vi.fn()}
      />,
    );

    await user.hover(screen.getByText('max_steps'));

    expect(await screen.findByText('limit')).toBeTruthy();
    // The tooltip names the reason too, since the cell can truncate it.
    expect(screen.getAllByText('max_steps')).toHaveLength(2);
    expect(screen.getByText('5')).toBeTruthy();
    expect(screen.getByText('scope')).toBeTruthy();
    expect(screen.getByText('agent')).toBeTruthy();
  });

  it('falls back to the error-based status and says the outcome was not recorded', async () => {
    const user = userEvent.setup();
    render(
      <ComposedTracesList
        columnPreferences={outcomeLast}
        traces={[makeTrace({ traceId: 'legacy', status: 'error' })]}
        onTraceClick={vi.fn()}
      />,
    );

    expect(outcomeCell('run legacy').textContent).toBe('ERR');
    expect(stopReasonCell('run legacy').textContent).toBe('');
    await user.hover(screen.getByText('ERR'));

    expect(await screen.findByText('Outcome not recorded; status from error')).toBeTruthy();
  });

  it('shows unknown and custom outcomes as neutral badges', () => {
    render(
      <ComposedTracesList
        columnPreferences={outcomeLast}
        traces={[
          makeTrace({ traceId: 'unknown', outcome: 'unknown' }),
          makeTrace({ traceId: 'custom', outcome: 'handed_off' }),
        ]}
        onTraceClick={vi.fn()}
      />,
    );

    expect(screen.getByText('Unknown').className).toContain('text-badge-neutral-foreground');
    expect(screen.getByText('handed_off').className).toContain('text-badge-neutral-foreground');
  });

  it('shows the Status column in a threads list, which records no outcome', () => {
    const { container } = render(
      <ComposedTracesList
        columnPreferences={outcomeLast}
        kind="threads"
        traces={[makeTrace({ traceId: 'thread', status: 'error', outcome: 'limit' })]}
        onTraceClick={vi.fn()}
      />,
    );

    expect(headerTexts(container)).toContain('Status');
    expect(headerTexts(container)).not.toContain('Stop reason');
    expect(cellFromEnd('run thread', 0).textContent).toBe('ERR');
  });
});

describe('TracesList — time to first chunk column', () => {
  const ttfcOnly = { visibleColumns: ['timeToFirstChunk'], customColumns: [], metadataKeys: [] } as const;

  it('labels the column TTFC right after Outcome', () => {
    const { container } = render(
      <ComposedTracesList traces={[]} columnPreferences={ttfcOnly} onTraceClick={vi.fn()} />,
    );

    expect(headerTexts(container)).toEqual(['Start', 'Primitive name', 'Outcome', 'Stop reason', 'TTFC']);
  });

  it('shows how long each root took to stream its first chunk, leaving rows that never streamed empty', () => {
    const { container } = render(
      <ComposedTracesList
        columnPreferences={ttfcOnly}
        traces={[
          makeTrace({ traceId: 'trace-streamed', timeToFirstChunkMs: 412 }),
          makeTrace({ traceId: 'trace-slow', timeToFirstChunkMs: 1830 }),
          makeTrace({ traceId: 'trace-never-streamed', timeToFirstChunkMs: null }),
          makeTrace({ traceId: 'trace-unreported' }),
        ]}
        onTraceClick={vi.fn()}
      />,
    );

    const top = container.querySelector('.data-list-top');
    assert(top);
    const ttfc = screen
      .getAllByRole('button')
      .filter(row => !top.contains(row))
      .map(row => row.lastElementChild?.textContent);
    expect(ttfc).toEqual(['412ms', '1.83s', '', '']);
  });
});

describe('TracesList — time to first token column', () => {
  const ttftOnly = { visibleColumns: ['timeToFirstToken'], customColumns: [], metadataKeys: [] } as const;

  it('labels the column TTFT right after Outcome', () => {
    const { container } = render(
      <ComposedTracesList traces={[]} columnPreferences={ttftOnly} onTraceClick={vi.fn()} />,
    );

    expect(headerTexts(container)).toEqual(['Start', 'Primitive name', 'Outcome', 'Stop reason', 'TTFT']);
  });

  it('places TTFT right after TTFC when both are shown', () => {
    const { container } = render(
      <ComposedTracesList
        traces={[]}
        columnPreferences={{
          visibleColumns: ['timeToFirstToken', 'timeToFirstChunk'],
          customColumns: [],
          metadataKeys: [],
        }}
        onTraceClick={vi.fn()}
      />,
    );

    expect(headerTexts(container)).toEqual(['Start', 'Primitive name', 'Outcome', 'Stop reason', 'TTFC', 'TTFT']);
  });

  it("shows how long each root's model took to produce its first token, leaving rows without one empty", () => {
    const { container } = render(
      <ComposedTracesList
        columnPreferences={ttftOnly}
        traces={[
          makeTrace({ traceId: 'trace-streamed', timeToFirstTokenMs: 538 }),
          makeTrace({ traceId: 'trace-slow', timeToFirstTokenMs: 2140 }),
          makeTrace({ traceId: 'trace-never-streamed', timeToFirstTokenMs: null }),
          makeTrace({ traceId: 'trace-unreported' }),
        ]}
        onTraceClick={vi.fn()}
      />,
    );

    const top = container.querySelector('.data-list-top');
    assert(top);
    const ttft = screen
      .getAllByRole('button')
      .filter(row => !top.contains(row))
      .map(row => row.lastElementChild?.textContent);
    expect(ttft).toEqual(['538ms', '2.14s', '', '']);
  });
});

describe('TracesList — name column', () => {
  it('shows the primitive name, falling back to the span name', () => {
    render(
      <ComposedTracesList
        traces={[
          makeTrace({ traceId: 'trace-named', entityName: 'Chef Agent V2 Model', name: 'chef-model-v2-agent' }),
          makeTrace({ traceId: 'trace-unnamed', name: 'custom span' }),
        ]}
        onTraceClick={vi.fn()}
      />,
    );

    expect(screen.getByText('Chef Agent V2 Model')).not.toBeNull();
    expect(screen.queryByText('chef-model-v2-agent')).toBeNull();
    expect(screen.getByText('custom span')).not.toBeNull();
  });
});

describe('TracesList — type column', () => {
  describe('when rows carry an entity type', () => {
    it('labels each row by its entity type', () => {
      render(
        <ComposedTracesList
          traces={[
            makeTrace({ traceId: 'trace-agent', entityType: 'agent', name: 'weatherAgent' }),
            makeTrace({ traceId: 'trace-tool', entityType: 'tool', name: 'fetchWeather' }),
          ]}
          onTraceClick={vi.fn()}
        />,
      );

      expect(screen.getByText('Agent')).not.toBeNull();
      expect(screen.getByText('Tool')).not.toBeNull();
      expect(screen.getByText('weatherAgent')).not.toBeNull();
      expect(screen.getByText('fetchWeather')).not.toBeNull();
    });
  });
});

describe('TracesList — failed row error', () => {
  const failedRow = makeTrace({
    traceId: FAILED_TRACE_ID,
    spanId: FAILED_SPAN_ID,
    status: 'error',
    errorPreview,
  });

  describe('when the host draws the full error', () => {
    const withFullError = (onTraceClick = vi.fn()) =>
      render(
        <ComposedTracesList
          traces={[failedRow]}
          onTraceClick={onTraceClick}
          errorDetails={row => <TraceErrorDetails span={failedSpanDetail.span} errorPreview={row.errorPreview} />}
        />,
      );

    it('shows it when hovering the cut-off preview', async () => {
      const user = userEvent.setup();
      withFullError();

      await user.hover(screen.getByText(errorPreview));

      expect(await screen.findByText(fullErrorMessage)).not.toBeNull();
      expect(screen.getByText('AI_APICallError')).not.toBeNull();
    });

    it('copies the error from the card without opening the trace', async () => {
      const user = userEvent.setup();
      const onTraceClick = vi.fn();
      withFullError(onTraceClick);

      await user.hover(screen.getByText(errorPreview));
      await screen.findByText(fullErrorMessage);
      await user.click(screen.getByRole('button', { name: 'Copy error' }));

      expect(await navigator.clipboard.readText()).toBe(fullErrorMessage);
      expect(onTraceClick).not.toHaveBeenCalled();
    });
  });

  describe('while the host loads the full error', () => {
    it('keeps the preview and says the full error is on its way', async () => {
      const user = userEvent.setup();
      render(
        <ComposedTracesList
          traces={[failedRow]}
          onTraceClick={vi.fn()}
          errorDetails={row => <TraceErrorDetailsSkeleton errorPreview={row.errorPreview} />}
        />,
      );

      await user.hover(screen.getByText(errorPreview));

      expect(await screen.findByRole('status', { name: 'Loading the full error' })).toBeTruthy();
      expect(screen.getAllByText(errorPreview)).toHaveLength(2);
    });
  });

  describe('when the host could not load the full error', () => {
    it('keeps the preview and says so', async () => {
      const user = userEvent.setup();
      render(
        <ComposedTracesList
          traces={[failedRow]}
          onTraceClick={vi.fn()}
          errorDetails={row => <TraceErrorDetailsError errorPreview={row.errorPreview} />}
        />,
      );

      await user.hover(screen.getByText(errorPreview));

      expect(await screen.findByText("Couldn't load the full error.")).not.toBeNull();
      expect(screen.getAllByText(errorPreview)).toHaveLength(2);
    });
  });

  describe('when the host draws no full error', () => {
    it('shows the stored preview in the card', async () => {
      const user = userEvent.setup();
      render(<ComposedTracesList traces={[failedRow]} onTraceClick={vi.fn()} />);

      await user.hover(screen.getByText(errorPreview));

      await waitFor(() => expect(screen.getAllByText(errorPreview)).toHaveLength(2));
    });
  });
});

describe('TracesList — rows', () => {
  it('reports the trace behind the row that was clicked', () => {
    const onTraceClick = vi.fn();
    const first = makeTrace({ traceId: 'trace-1' });
    render(<ComposedTracesList traces={[first, makeTrace({ traceId: 'trace-2' })]} onTraceClick={onTraceClick} />);

    screen.getAllByRole('button')[1]?.click();

    expect(onTraceClick).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'trace-2' }));
  });

  it('features the selected trace and leaves the others plain', () => {
    render(
      <ComposedTracesList
        traces={[makeTrace({ traceId: 'trace-1' }), makeTrace({ traceId: 'trace-2' })]}
        featuredTraceId="trace-2"
        onTraceClick={vi.fn()}
      />,
    );

    const rows = screen.getAllByRole('button');
    expect(rows[0]?.hasAttribute('data-featured')).toBe(false);
    expect(rows[1]?.hasAttribute('data-featured')).toBe(true);
  });

  it('needs the span to match too when branch rows share a trace', () => {
    render(
      <ComposedTracesList
        traces={[
          makeTrace({ traceId: 'trace-1', spanId: 'span-a', name: 'branch a' }),
          makeTrace({ traceId: 'trace-1', spanId: 'span-b', name: 'branch b' }),
        ]}
        featuredTraceId="trace-1"
        featuredSpanId="span-b"
        onTraceClick={vi.fn()}
      />,
    );

    const rows = screen.getAllByRole('button');
    expect(rows[0]?.hasAttribute('data-featured')).toBe(false);
    expect(rows[1]?.hasAttribute('data-featured')).toBe(true);
  });

  it('stamps a row by when it started, not when the record was created', () => {
    render(
      <ComposedTracesList
        traces={[
          makeTrace({
            traceId: 'trace-1',
            startedAt: new Date('2026-06-11T08:30:00.000Z'),
            createdAt: new Date('2026-06-12T19:45:00.000Z'),
          }),
        ]}
        onTraceClick={vi.fn()}
      />,
    );

    const row = screen.getAllByRole('button')[0];
    const startedLabel = new Date('2026-06-11T08:30:00.000Z').getDate().toString();
    expect(row?.textContent).toContain(startedLabel);
    expect(row?.textContent).not.toContain(new Date('2026-06-12T19:45:00.000Z').getDate().toString());
  });

  it('falls back to the created time when the trace never started', () => {
    render(
      <ComposedTracesList
        traces={[
          makeTrace({
            traceId: 'trace-1',
            startedAt: null,
            createdAt: new Date('2026-06-11T08:30:00.000Z'),
          }),
        ]}
        onTraceClick={vi.fn()}
      />,
    );

    // The row is stamped from createdAt rather than left blank.
    const row = screen.getAllByRole('button')[0];
    expect(row?.textContent).toContain(new Date('2026-06-11T08:30:00.000Z').getDate().toString());
  });

  it('prefers the preview the server rendered over one derived from the raw input', () => {
    render(
      <ComposedTracesList
        traces={[makeTrace({ traceId: 'trace-1', inputPreview: 'server preview', input: { raw: 'local input' } })]}
        onTraceClick={vi.fn()}
      />,
    );

    expect(screen.getByText('server preview')).toBeTruthy();
    expect(screen.queryByText(/local input/)).toBeNull();
  });

  it('derives a preview itself when the row carries none', () => {
    render(
      <ComposedTracesList
        traces={[makeTrace({ traceId: 'trace-1', input: { prompt: 'what is the weather' } })]}
        onTraceClick={vi.fn()}
      />,
    );

    expect(screen.getByText(/what is the weather/)).toBeTruthy();
  });

  it('explains the level icon only in a spans list, where rows mix traces and subtraces', () => {
    const trigger = (root: HTMLElement) => root.querySelector('[data-base-ui-tooltip-trigger]');

    const flat = render(<ComposedTracesList traces={[makeTrace({ traceId: 'trace-1' })]} onTraceClick={vi.fn()} />);
    expect(trigger(flat.container)).toBeNull();

    cleanup();

    const branches = render(
      <ComposedTracesList traces={[makeTrace({ traceId: 'trace-1' })]} kind="spans" onTraceClick={vi.fn()} />,
    );
    expect(trigger(branches.container)).not.toBeNull();
  });
});

/** The skeleton a traces explorer shows while its first page loads. */
function TracesSkeleton() {
  return (
    <TracesList.Skeleton
      columns={traceListColumns(DEFAULT_TRACE_COLUMN_PREFERENCES)}
      listId="all-traces"
      label="Loading traces"
    />
  );
}

describe('TracesList columns a host adds', () => {
  it('draws the column in the header and in every row alike', () => {
    const scoreColumn: TracesListColumn = {
      key: 'score',
      width: '6rem',
      header: <TracesDataList.TopCell>Score</TracesDataList.TopCell>,
      cell: row => <DataList.TextCell>{row.traceId === 'trace-1' ? '0.9' : '0.4'}</DataList.TextCell>,
    };
    render(
      <TracesList
        rows={[makeTrace({ traceId: 'trace-1' }), makeTrace({ traceId: 'trace-2' })]}
        columns={[...traceListColumns(DEFAULT_TRACE_COLUMN_PREFERENCES), scoreColumn]}
        listId="all-traces"
      >
        <TracesList.Header />
        <TracesList.Rows onRowClick={vi.fn()} />
      </TracesList>,
    );

    expect(screen.getByText('Score')).toBeTruthy();
    expect(screen.getByText('0.9')).toBeTruthy();
    expect(screen.getByText('0.4')).toBeTruthy();
  });
});

describe('TracesList.Skeleton', () => {
  it('announces the list is loading', () => {
    render(<TracesSkeleton />);

    expect(screen.getByRole('status', { name: 'Loading traces' })).toBeTruthy();
  });

  it('keeps the headers of the columns the list will show', () => {
    const { container } = render(<TracesSkeleton />);

    expect(headerTexts(container)).toEqual(
      headerTexts(render(<ComposedTracesList traces={[]} onTraceClick={vi.fn()} />).container),
    );
  });

  it('offers no row to open and no empty-state copy', () => {
    render(<TracesSkeleton />);

    expect(screen.queryByText('No traces found yet')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('TracesList — pagination footer', () => {
  describe('when the host has another page', () => {
    it('asks for it once the end of the list scrolls into view', async () => {
      const observed: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
            observed.push(callback);
          }
          observe() {}
          disconnect() {}
        },
      );
      const onLoadMore = vi.fn();
      render(
        <ComposedTracesList
          traces={[makeTrace({ traceId: 'a' })]}
          onTraceClick={vi.fn()}
          footer={<TracesList.LoadMore onLoadMore={onLoadMore} />}
        />,
      );

      await waitFor(() => expect(observed.length).toBeGreaterThan(0));
      act(() => observed.forEach(callback => callback([{ isIntersecting: true }])));

      expect(onLoadMore).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    });
  });

  describe('when the host is loading the next page', () => {
    it('shows loading rows under the rows', () => {
      render(
        <ComposedTracesList
          traces={[makeTrace({ traceId: 'a' })]}
          onTraceClick={vi.fn()}
          footer={<TracesList.LoadingMore label="Loading more traces" />}
        />,
      );

      const loading = screen.getByRole('status', { name: 'Loading more traces' });
      expect(loading.getAttribute('data-slot')).toBe('data-list-loading-rows');
    });
  });
});

describe('TracesList — empty', () => {
  it('distinguishes an empty result from an empty filter result', () => {
    const unfiltered = render(<ComposedTracesList traces={[]} onTraceClick={vi.fn()} />);
    expect(screen.getByText('No traces found yet')).toBeTruthy();
    expect(unfiltered.container).toBeTruthy();

    cleanup();

    render(<ComposedTracesList traces={[]} filtersApplied onTraceClick={vi.fn()} />);
    expect(screen.getByText('No traces found for applied filters')).toBeTruthy();
  });

  it('names spans in the empty messages of a span list', () => {
    render(<ComposedTracesList traces={[]} kind="spans" onTraceClick={vi.fn()} />);
    expect(screen.getByText('No spans found yet')).toBeTruthy();

    cleanup();

    render(<ComposedTracesList traces={[]} kind="spans" filtersApplied onTraceClick={vi.fn()} />);
    expect(screen.getByText('No spans found for applied filters')).toBeTruthy();
  });

  it('names threads in the empty messages of a thread list', () => {
    render(<ComposedTracesList traces={[]} kind="threads" onTraceClick={vi.fn()} />);
    expect(screen.getByText('No threads found yet')).toBeTruthy();

    cleanup();

    render(<ComposedTracesList traces={[]} kind="threads" filtersApplied onTraceClick={vi.fn()} />);
    expect(screen.getByText('No threads found for applied filters')).toBeTruthy();
  });
});

describe('TracesList — usage cells', () => {
  const usageColumns = {
    visibleColumns: ['inputTokens', 'outputTokens', 'estimatedCost'] as const,
    customColumns: [],
    metadataKeys: [] as string[],
  };

  describe('when the total tokens column is visible and usage is present', () => {
    it('shows the sum of input and output tokens', () => {
      const { container } = render(
        <ComposedTracesList
          traces={[makeTrace({ traceId: 'trace-1' })]}
          columnPreferences={{ visibleColumns: ['totalTokens'], customColumns: [], metadataKeys: [] }}
          usageByTraceId={new Map([['trace-1', { inputTokens: 12_000, outputTokens: 400 }]])}
          onTraceClick={vi.fn()}
        />,
      );

      const headers = headerTexts(container);
      expect(headers).toEqual(['Start', 'Primitive name', 'Outcome', 'Stop reason', 'Total tokens']);
      expect(screen.getByText('12.4K')).toBeTruthy();
    });

    it('leaves the cell blank when neither token count is known', () => {
      render(
        <ComposedTracesList
          traces={[makeTrace({ traceId: 'trace-1' })]}
          columnPreferences={{ visibleColumns: ['totalTokens'], customColumns: [], metadataKeys: [] }}
          usageByTraceId={new Map([['trace-1', { estimatedCost: 1 }]])}
          onTraceClick={vi.fn()}
        />,
      );

      expect(screen.getAllByRole('button')[0]?.textContent).not.toContain('NaN');
      expect(screen.queryByText('0')).toBeNull();
    });
  });

  it('shows the totals for the trace they belong to', () => {
    render(
      <ComposedTracesList
        traces={[makeTrace({ traceId: 'trace-1' })]}
        columnPreferences={usageColumns}
        usageByTraceId={
          new Map([['trace-1', { inputTokens: 12_400, outputTokens: 800, estimatedCost: 0.0123, costUnit: 'eur' }]])
        }
        onTraceClick={vi.fn()}
      />,
    );

    expect(screen.getByText('12.4K')).toBeTruthy();
    expect(screen.getByText('800')).toBeTruthy();
    expect(screen.getByText('0.01 eur')).toBeTruthy();
  });

  it('leaves the usage cells blank for a trace with no totals', () => {
    render(
      <ComposedTracesList
        traces={[makeTrace({ traceId: 'trace-1' })]}
        columnPreferences={usageColumns}
        usageByTraceId={new Map()}
        onTraceClick={vi.fn()}
      />,
    );

    expect(screen.queryByText('12.4K')).toBeNull();
    expect(screen.getAllByRole('button')[0]?.textContent).not.toContain('NaN');
  });
});

describe('TracesList — metadata cells', () => {
  it('shows the value under each selected metadata key', () => {
    render(
      <ComposedTracesList
        traces={[makeTrace({ traceId: 'trace-1', metadata: { tenantId: 'acme', region: 'eu-west-1' } })]}
        columnPreferences={{ visibleColumns: [], customColumns: [], metadataKeys: ['tenantId', 'region'] }}
        onTraceClick={vi.fn()}
      />,
    );

    expect(screen.getByText('acme')).toBeTruthy();
    expect(screen.getByText('eu-west-1')).toBeTruthy();
  });

  it('leaves the cell alone when the trace carries no such key', () => {
    render(
      <ComposedTracesList
        traces={[makeTrace({ traceId: 'trace-1', metadata: { tenantId: 'acme' } })]}
        columnPreferences={{ visibleColumns: [], customColumns: [], metadataKeys: ['tenantId', 'missing'] }}
        onTraceClick={vi.fn()}
      />,
    );

    expect(screen.getByText('acme')).toBeTruthy();
    expect(screen.getAllByRole('button')[0]?.textContent).not.toContain('undefined');
  });
});

describe('TracesList — environment and end time cells', () => {
  describe('when the environment column is visible', () => {
    it('renders the header and the value, with a dash when the trace has none', () => {
      const { container } = render(
        <ComposedTracesList
          traces={[
            makeTrace({ traceId: 'trace-1', environment: 'production' }),
            makeTrace({ traceId: 'trace-2', environment: null }),
          ]}
          columnPreferences={{ visibleColumns: ['environment'], customColumns: [], metadataKeys: [] }}
          onTraceClick={vi.fn()}
        />,
      );

      const headers = headerTexts(container);
      expect(headers).toEqual(['Start', 'Primitive name', 'Outcome', 'Stop reason', 'Environment']);
      expect(screen.getByText('production')).toBeTruthy();
      expect(screen.getByText('—')).toBeTruthy();
    });
  });

  describe('when the end time column is visible', () => {
    it('formats the end timestamp like the start one, without the year', () => {
      render(
        <ComposedTracesList
          traces={[makeTrace({ traceId: 'trace-1', endedAt: new Date(2026, 5, 10, 13, 7, 47) })]}
          columnPreferences={{ visibleColumns: ['endTime'], customColumns: [], metadataKeys: [] }}
          onTraceClick={vi.fn()}
        />,
      );

      expect(screen.getByText('End')).toBeTruthy();
      const endedAt = new Date(2026, 5, 10, 13, 7, 47);
      const title = new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
      }).format(endedAt);
      const visible = new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
      }).format(endedAt);
      expect(screen.getByTitle(title).textContent).toBe(visible);
    });
  });
});

describe('TracesList — custom columns', () => {
  describe('when a threadId custom column is added', () => {
    it('renders the header and each row value', () => {
      const { container } = render(
        <ComposedTracesList
          traces={[makeTrace({ traceId: 'trace-1', threadId: 'thread-42' })]}
          columnPreferences={{ visibleColumns: [], customColumns: ['threadId'], metadataKeys: [] }}
          onTraceClick={vi.fn()}
        />,
      );

      const headers = headerTexts(container);
      expect(headers).toEqual(['Start', 'Primitive name', 'Outcome', 'Stop reason', 'Thread ID']);
      expect(screen.getByText('thread-42')).toBeTruthy();
    });

    it('offers to filter by any value currently listed from the header menu', async () => {
      const onFilterByField = vi.fn();
      render(
        <ComposedTracesList
          traces={[
            makeTrace({ traceId: 'trace-1', threadId: 'thread-42' }),
            makeTrace({ traceId: 'trace-2', threadId: 'thread-42' }),
            makeTrace({ traceId: 'trace-3', threadId: 'thread-7' }),
            makeTrace({ traceId: 'trace-4', threadId: null }),
          ]}
          columnPreferences={{ visibleColumns: [], customColumns: ['threadId'], metadataKeys: [] }}
          onTraceClick={vi.fn()}
          onFilterByField={onFilterByField}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Thread ID' }));

      const items = await screen.findAllByRole('menuitem');
      expect(items.map(item => item.textContent)).toEqual(['thread-42', 'thread-7']);

      const second = items[1];
      assert(second);
      fireEvent.click(second);
      expect(onFilterByField).toHaveBeenCalledWith('threadId', 'thread-7');
    });

    it('renders a plain header when no filter handler is wired', () => {
      render(
        <ComposedTracesList
          traces={[makeTrace({ traceId: 'trace-1', threadId: 'thread-42' })]}
          columnPreferences={{ visibleColumns: [], customColumns: ['threadId'], metadataKeys: [] }}
          onTraceClick={vi.fn()}
        />,
      );

      expect(screen.queryByRole('button', { name: 'Thread ID' })).toBeNull();
      expect(screen.getByText('Thread ID')).toBeTruthy();
    });
  });
});

describe('TracesList — scroll container', () => {
  const gridOf = (container: HTMLElement) => container.querySelector('[style*="grid-template-columns"]');

  it('keeps the same scroll container once a query resolves', () => {
    const { container, rerender } = render(<ComposedTracesList traces={[]} onTraceClick={vi.fn()} />);
    const gridBefore = gridOf(container);

    rerender(<ComposedTracesList traces={[makeTrace({ traceId: 'trace-1' })]} onTraceClick={vi.fn()} />);

    expect(gridOf(container)).toBe(gridBefore);
  });
});

describe('TracesList — the virtual window', () => {
  const spacersIn = (container: HTMLElement) =>
    Array.from(container.querySelectorAll<HTMLElement>('.col-span-full[style*="height"]')).map(
      spacer => spacer.style.height,
    );

  it('reserves no room above or below a list that fits', () => {
    const { container } = render(
      <ComposedTracesList
        traces={[makeTrace({ traceId: 'trace-1' }), makeTrace({ traceId: 'trace-2' })]}
        onTraceClick={vi.fn()}
      />,
    );

    // Every row is on screen, so nothing is scrolled past in either direction.
    expect(spacersIn(container)).toEqual([]);
  });

  it('reserves room below for the rows it did not render', () => {
    const traces = Array.from({ length: 400 }, (_, index) => makeTrace({ traceId: `trace-${index}` }));
    const { container } = render(<ComposedTracesList traces={traces} onTraceClick={vi.fn()} />);

    expect(screen.getAllByRole('button').length).toBeLessThan(traces.length);

    // The window opens at the top: nothing is scrolled past above it, and the
    // rows below it still hold their place in the scroll height.
    const spacers = spacersIn(container);
    expect(spacers).toHaveLength(1);
    expect(Number.parseFloat(spacers[0] ?? '0')).toBeGreaterThan(0);
  });
});

describe('TracesList — the duration column', () => {
  it('shows how long each trace took', () => {
    render(
      <ComposedTracesList
        traces={[
          makeTrace({
            traceId: 'trace-1',
            startedAt: new Date('2026-06-10T00:00:00.000Z'),
            endedAt: new Date('2026-06-10T00:00:46.301Z'),
          }),
        ]}
        columnPreferences={{ visibleColumns: ['duration'], customColumns: [], metadataKeys: [] }}
        onTraceClick={vi.fn()}
      />,
    );

    expect(screen.getByText('46.3s')).toBeTruthy();
  });

  it('leaves the duration out when the column is not selected', () => {
    render(
      <ComposedTracesList
        traces={[
          makeTrace({
            traceId: 'trace-1',
            startedAt: new Date('2026-06-10T00:00:00.000Z'),
            endedAt: new Date('2026-06-10T00:00:46.301Z'),
          }),
        ]}
        columnPreferences={{ visibleColumns: [], customColumns: [], metadataKeys: [] }}
        onTraceClick={vi.fn()}
      />,
    );

    expect(screen.queryByText('46.3s')).toBeNull();
  });
});

describe('TracesList — featuring by trace alone', () => {
  it('features a branch row by its trace when no span was named', () => {
    render(
      <ComposedTracesList
        traces={[
          makeTrace({ traceId: 'trace-1', spanId: 'span-a', name: 'branch a' }),
          makeTrace({ traceId: 'trace-2', spanId: 'span-b', name: 'branch b' }),
        ]}
        featuredTraceId="trace-1"
        onTraceClick={vi.fn()}
      />,
    );

    const rows = screen.getAllByRole('button');
    expect(rows[0]?.hasAttribute('data-featured')).toBe(true);
    expect(rows[1]?.hasAttribute('data-featured')).toBe(false);
  });
});

describe('TracesList column reordering', () => {
  function dragHeader(container: HTMLElement, from: string, to: string) {
    const top = container.querySelector('.data-list-top');
    assert(top);
    const cells = Array.from(top.children) as HTMLElement[];
    const source = cells.find(cell => cell.textContent === from);
    const target = cells.find(cell => cell.textContent === to);
    assert(source && target);
    const data = new Map<string, string>();
    const dataTransfer = {
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? '',
      types: ['application/x-mastra-data-list-column'],
      effectAllowed: 'move',
      dropEffect: 'move',
    };
    fireEvent.dragStart(source, { dataTransfer });
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });
  }

  function visualHeaders(container: HTMLElement): string[] {
    const top = container.querySelector('.data-list-top');
    assert(top);
    const cells = Array.from(top.children) as HTMLElement[];
    const css = container.querySelector('style')?.textContent ?? '';
    const orderOf = (index: number) =>
      Number(new RegExp(`nth-child\\(${index + 1}\\) \\{ order: (\\d+)`).exec(css)?.[1]);
    return cells
      .map((cell, index) => ({ text: cell.textContent ?? '', order: orderOf(index) }))
      .sort((a, b) => a.order - b.order)
      .map(cell => cell.text);
  }

  describe('when every column is rendered', () => {
    it('makes every header draggable, including the Start column', () => {
      const { container } = render(
        <ComposedTracesList traces={[makeTrace({ traceId: 'trace-1' })]} onTraceClick={vi.fn()} />,
      );
      const top = container.querySelector('.data-list-top');
      assert(top);
      expect(Array.from(top.children).every(cell => cell.getAttribute('draggable') === 'true')).toBe(true);
    });
  });

  describe('when a column is moved and then optional columns change', () => {
    it('keeps the moved order by column key', () => {
      const traces = [makeTrace({ traceId: 'trace-1' })];
      const base = { visibleColumns: ['type', 'input', 'duration'] as const, customColumns: [], metadataKeys: [] };
      const { container, rerender } = render(
        <ComposedTracesList traces={traces} columnPreferences={base} onTraceClick={vi.fn()} />,
      );
      dragHeader(container, 'Outcome', 'Start');
      expect(visualHeaders(container)).toEqual([
        'Outcome',
        'Start',
        'Primitive type',
        'Primitive name',
        'Input',
        'Stop reason',
        'Duration',
      ]);

      rerender(
        <ComposedTracesList
          traces={traces}
          columnPreferences={{ ...base, visibleColumns: ['input', 'duration'], metadataKeys: ['tenant'] }}
          onTraceClick={vi.fn()}
        />,
      );
      expect(visualHeaders(container)).toEqual([
        'Outcome',
        'Start',
        'Primitive name',
        'Input',
        'Stop reason',
        'Duration',
        'tenant',
      ]);
    });
  });
});
