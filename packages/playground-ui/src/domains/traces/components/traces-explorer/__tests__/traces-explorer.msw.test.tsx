// @vitest-environment jsdom
import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import { Profiler, createContext, useContext, useState } from 'react';
import type { ReactNode, ComponentProps } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TRACE_DATE_PRESET_PARAM,
  TRACE_FILTER_BAR_OPERATORS,
  applyTracePropertyFilterTokens,
} from '../../../trace-filters';
import { serializeTraceColumnPreferences } from '../../../trace-list-columns';
import type { TraceColumnPreferences } from '../../../trace-list-columns';
import {
  TracesExplorer,
  useTracesConfig,
  useTracesFilterBar,
  useTracesFilterBarFields,
  useTracesFilters,
} from '../index';
import type { FeedbackOptions, TracesExplorerFeatures, TracesExplorerRootProps } from '../index';
import { DEFAULT_TRACES_FILTERS, DEFAULT_TRACES_SORT, EMPTY_TRACES_SELECTION } from '../traces-explorer-actions';
import type { TracesExplorerState, TracesFilters, TracesSelection, TracesSort } from '../traces-explorer-actions';
import {
  bookingTraceSpans,
  emptyDatasets,
  emptyEntityNames,
  emptyEnvironments,
  emptyFeedback,
  emptyLightTraces,
  emptyScorers,
  emptyScores,
  emptyTraceQueryFields,
  emptyTracesPage,
  firstChunkTracesPage,
  idleDeltaBatch,
  noDeltaPollingCapabilities,
  noRootDurationCapabilities,
  outcomeCapabilities,
  outcomeTracesPage,
  noSpanQueryCapabilities,
  noThreadRowsCapabilities,
  noTimeToFirstChunkCapabilities,
  noTimeToFirstChunkSortCapabilities,
  noTimeToFirstTokenCapabilities,
  noTimeToFirstTokenSortCapabilities,
  streamedTracesPage,
  traceQueryCapabilities,
  twoTracesPage,
  weatherRootSpan,
  weatherToolSpan,
  weatherTraceSpans,
  weatherTraceUsage,
  weatherTraceWithoutSpans,
  workflowTracesPage,
  weatherThreadLightTraces,
  weatherThreadTraceSpans,
} from './fixtures/traces-explorer';
import { StudioFilterBar, StudioPanel, StudioSavedViews, StudioTracesExplorer } from './studio-traces-explorer';
import type { StudioPanelProps, StudioTracesExplorerProps } from './studio-traces-explorer';
import {
  OBSERVABILITY_LIST_POLL_INTERVAL_MS,
  OBSERVABILITY_LIST_REFETCH_INTERVAL_MS,
} from '@/domains/observability/list-polling';
import { savedViewFromSearchParams } from '@/domains/observability/saved-view-state';
import { SavedViewsProvider } from '@/domains/observability/saved-views';
import { createInMemorySavedViewsSource } from '@/domains/observability/saved-views/__tests__/fixtures/in-memory-source';
import { FilterBar } from '@/ds/components/FilterBar';
import type { FilterBarExpression, FilterBarField } from '@/ds/components/FilterBar';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';
import { SearchParamsHost } from '@/test/search-params-host';

const TRACE_COLUMN_STORAGE_KEY = `mastra:traces:columns:${TEST_BASE_URL}:/api`;
const SCOPE_TOKENS: TracesFilters['tokens'] = [
  { fieldId: 'rootEntityType', value: 'agent' },
  { fieldId: 'entityId', value: 'weather-agent' },
];

/** List (page) requests only; delta polls go to `onDeltaPoll`. */
const onTraceQuery = vi.fn<(body: unknown) => void>();
const onDeltaPoll = vi.fn<(body: unknown) => void>();

const isDeltaPoll = (body: unknown) => (body as { mode?: string } | null)?.mode === 'delta';
const onUsageRequest = vi.fn<() => void>();
const onHostFilterChange = vi.fn<(expression: FilterBarExpression) => void>();

const regionField: FilterBarField = { id: 'region', label: 'Region', operators: ['is'] };

/** A host bar: its own design-system FilterBar with an extra field, fed by the explorer hooks. */
function HostFilterBar() {
  const filterBarFields = useTracesFilterBarFields();
  const { filterBarValue, onFilterBarChange } = useTracesFilterBar();
  return (
    <FilterBar
      aria-label="Trace filters"
      fields={[regionField, ...filterBarFields]}
      operators={TRACE_FILTER_BAR_OPERATORS}
      value={{
        ...filterBarValue,
        nodes: [{ id: 'region', fieldId: 'region', operatorId: 'is', value: 'eu' }, ...filterBarValue.nodes],
      }}
      onValueChange={expression => {
        onHostFilterChange(expression);
        onFilterBarChange({ ...expression, nodes: expression.nodes.filter(node => node.id !== 'region') });
      }}
    >
      <TracesExplorer.FilterChips timeRange={<TracesExplorer.TimeRangeChip minDate={new Date(0)} />} />
    </FilterBar>
  );
}
const onFeedbackRequest = vi.fn<() => void>();
const onLightListRequest = vi.fn<() => void>();

type MetricsSupport = { supported: boolean };
// Stable like the host's memoized value; an inline default would re-notify Config consumers on every harness render.
const METRICS_SUPPORTED: MetricsSupport = { supported: true };

const setExplorerHandlers = (
  capabilities: GetObservabilityCapabilitiesResponse = traceQueryCapabilities,
  tracesPage = twoTracesPage,
) => {
  server.use(
    http.get(`${TEST_BASE_URL}/api/observability/capabilities`, () => HttpResponse.json(capabilities)),
    http.post(`${TEST_BASE_URL}/api/observability/traces/query`, async ({ request }) => {
      const body = await request.json();
      if (isDeltaPoll(body)) {
        onDeltaPoll(body);
        return HttpResponse.json(idleDeltaBatch);
      }
      onTraceQuery(body);
      return HttpResponse.json(tracesPage);
    }),
    http.get(`${TEST_BASE_URL}/api/observability/traces/light`, () => {
      onLightListRequest();
      return HttpResponse.json(emptyLightTraces);
    }),
    http.post(`${TEST_BASE_URL}/api/observability/traces/query/fields`, () => HttpResponse.json(emptyTraceQueryFields)),
    http.get(`${TEST_BASE_URL}/api/observability/discovery/entity-names`, () => HttpResponse.json(emptyEntityNames)),
    http.get(`${TEST_BASE_URL}/api/observability/discovery/environments`, () => HttpResponse.json(emptyEnvironments)),
    http.get(`${TEST_BASE_URL}/api/observability/feedback`, () => {
      onFeedbackRequest();
      return HttpResponse.json(emptyFeedback);
    }),
    http.get(`${TEST_BASE_URL}/api/scores/scorers`, () => HttpResponse.json(emptyScorers)),
    http.get(`${TEST_BASE_URL}/api/datasets`, () => HttpResponse.json(emptyDatasets)),
    http.get(`${TEST_BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json({ servers: [], totalCount: 0 })),
    http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId/:spanId/scores`, () => HttpResponse.json(emptyScores)),
    http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId/spans/:spanId`, () =>
      HttpResponse.json(weatherRootSpan),
    ),
    http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId`, () => HttpResponse.json(weatherTraceSpans)),
    http.post(`${TEST_BASE_URL}/api/observability/metrics/breakdown`, () => {
      onUsageRequest();
      return HttpResponse.json(weatherTraceUsage);
    }),
  );
};

type HarnessProps = {
  /** Shown next to the view links in the layout's tabs row. */
  tabs?: ReactNode;
  initialSelection?: TracesSelection;
  initialFilters?: TracesFilters;
  scope?: { entityId: string; entityType?: 'agent' };
  metricsSupport?: MetricsSupport;
  features?: TracesExplorerFeatures;
  rootSource?: TracesExplorerRootProps['rootSource'];
  feedbackOptions?: FeedbackOptions;
  /** The host's default filters, passed to the explorer as `initialFilters`. */
  baselineFilters?: TracesFilters;
  filterBar?: ReactNode;
  onChange?: (next: TracesExplorerState) => void;
  initialSort?: TracesSort;
  onSortChange?: (next: TracesSort) => void;
  traceHref?: StudioTracesExplorerProps['traceHref'];
  renderError?: StudioTracesExplorerProps['renderError'];
  panelProps?: StudioPanelProps;
};

// Stands in for the host's view switch, which offers each view only when its query API is on.
function ViewLinks() {
  const { withSpanQuery, withThreadQuery } = useTracesConfig();
  return (
    <>
      {withSpanQuery ? <a href="/spans">Spans view</a> : null}
      {withThreadQuery ? <a href="/threads">Threads view</a> : null}
    </>
  );
}

/** Moves the host to another selection, as its own links do (e.g. Studio's score links inside the thread). */
const HostNavigationContext = createContext<(selection: TracesSelection) => void>(() => {});

/** A host link to another selection, rendered wherever the host puts it. */
function HostSelectionLink({ label, selection }: { label: string; selection: TracesSelection }) {
  const navigate = useContext(HostNavigationContext);
  return (
    <button type="button" onClick={() => navigate(selection)}>
      {label}
    </button>
  );
}

// Plain React state stands in for the host: no router, no search params.
function Harness({
  initialSelection = EMPTY_TRACES_SELECTION,
  initialFilters = DEFAULT_TRACES_FILTERS,
  scope,
  metricsSupport = METRICS_SUPPORTED,
  features,
  rootSource,
  feedbackOptions,
  baselineFilters,
  filterBar,
  onChange,
  initialSort = DEFAULT_TRACES_SORT,
  onSortChange,
  traceHref,
  renderError,
  panelProps,
  tabs,
}: HarnessProps) {
  const [selection, setSelection] = useState(initialSelection);
  const [filters, setFilters] = useState(initialFilters);
  const [sort, setSort] = useState<TracesSort>(initialSort);

  return (
    <HostNavigationContext.Provider value={setSelection}>
      <StudioTracesExplorer
        selection={selection}
        filters={filters}
        onChange={next => {
          onChange?.(next);
          setSelection(next.selection);
          setFilters(next.filters);
        }}
        sort={sort}
        onSortChange={next => {
          onSortChange?.(next);
          setSort(next);
        }}
        scope={scope}
        metricsSupport={metricsSupport}
        features={features}
        rootSource={rootSource}
        feedbackOptions={feedbackOptions}
        initialFilters={baselineFilters}
        traceHref={traceHref}
        renderError={renderError}
        frame={{
          tabs: (
            <>
              <ViewLinks />
              {tabs}
            </>
          ),
          actionRow: (
            <div>
              {filterBar ?? <StudioFilterBar />}
              <TracesExplorer.ColumnsMenu />
            </div>
          ),
        }}
      >
        <StudioPanel {...panelProps} />
      </StudioTracesExplorer>
    </HostNavigationContext.Provider>
  );
}

const renderExplorer = (props: HarnessProps = {}, navigate?: ComponentProps<typeof TestLinkProvider>['navigate']) =>
  renderWithProviders(
    <TestLinkProvider navigate={navigate}>
      <Harness {...props} />
    </TestLinkProvider>,
  );

const settle = async (queryClient: { isFetching: () => number }) => {
  await waitFor(() => {
    expect(screen.queryByTestId('traces-page-skeleton')).toBeNull();
    expect(queryClient.isFetching()).toBe(0);
  });
};

const getFilterChips = () => [...document.querySelectorAll<HTMLElement>('[data-slot="filter-bar-chip"]')];
// By its slot, not its accessible name: while the trace drawer is open, its modal `aria-hidden` can land on
// the group itself, which then has no accessible name.
const getTimeRange = () => {
  const group = document.querySelector<HTMLElement>('[data-slot="filter-bar-time-range"]');
  if (!group) throw new Error('The time range chip is not rendered');
  return group;
};
/** The weather trace is a turn of `weather-thread`, which holds an earlier turn too; the booking trace has no thread. */
const setThreadHandlers = () => {
  setExplorerHandlers();
  server.use(
    http.get(`${TEST_BASE_URL}/api/observability/traces/light`, () => HttpResponse.json(weatherThreadLightTraces)),
    http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId`, ({ params }) =>
      HttpResponse.json(params.traceId === 'trace-booking' ? bookingTraceSpans : weatherThreadTraceSpans),
    ),
  );
};
const traceRow = (input: string) => screen.getByRole('button', { name: new RegExp(input) });
const traceDialog = () => screen.queryByRole('dialog', { name: 'Trace details' });

beforeAll(() => {
  // jsdom has no layout; without a sized scroll container the virtualizer renders no rows.
  class ResizeObserverStub {
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const size = [{ inlineSize: 1200, blockSize: 800 }];
      this.callback(
        [
          {
            target,
            contentRect: new DOMRect(0, 0, 1200, 800),
            borderBoxSize: size,
            contentBoxSize: size,
            devicePixelContentBoxSize: size,
          },
        ],
        this,
      );
    }
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = ResizeObserverStub;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 800));
  // The virtualizer sizes its scroll container from clientWidth/clientHeight.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
  Element.prototype.getAnimations ??= () => [];
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    TRACE_COLUMN_STORAGE_KEY,
    serializeTraceColumnPreferences({ visibleColumns: ['input', 'inputTokens'], customColumns: [], metadataKeys: [] }),
  );
  onTraceQuery.mockClear();
  onDeltaPoll.mockClear();
  onUsageRequest.mockClear();
  onFeedbackRequest.mockClear();
  onLightListRequest.mockClear();
});

// The list virtualizer schedules a 150ms scroll debounce its cleanup never cancels; let it
// expire before jsdom is torn down.
afterAll(async () => {
  await new Promise(resolve => setTimeout(resolve, 200));
});

describe('TracesExplorer', () => {
  describe('when the server lists traces', () => {
    it('renders a row per trace', async () => {
      setExplorerHandlers();

      renderExplorer();

      expect(await screen.findByText('What is the weather in Paris?')).toBeTruthy();
      expect(screen.getByText('Book a table for two')).toBeTruthy();
    });

    it('has no thread message-count column', async () => {
      localStorage.clear();
      setExplorerHandlers();

      renderExplorer();

      expect(await screen.findByText('What is the weather in Paris?')).toBeTruthy();
      expect(screen.getByText('Outcome')).toBeTruthy();
      expect(screen.queryByText('Messages')).toBeNull();
    });
  });

  describe('when the list request fails', () => {
    type ListResponse = 'ok' | 'fail' | 'hold';
    /** Answers successive list requests in order; a `hold` waits for `release`. The last entry repeats. */
    const respondInOrder = (responses: ListResponse[]) => {
      setExplorerHandlers();
      let release!: () => void;
      const held = new Promise<void>(resolve => (release = resolve));
      let calls = 0;
      server.use(
        http.post(`${TEST_BASE_URL}/api/observability/traces/query`, async ({ request }) => {
          if (isDeltaPoll(await request.json())) return HttpResponse.json(idleDeltaBatch);
          const response = responses[Math.min(calls, responses.length - 1)];
          calls += 1;
          if (response === 'fail') return HttpResponse.json({ error: 'Service busy' }, { status: 503 });
          if (response === 'hold') await held;
          return HttpResponse.json(twoTracesPage);
        }),
      );
      return { release, listRequests: () => calls };
    };

    const hostError: StudioTracesExplorerProps['renderError'] = ({ error, refetch, isFetching }) => (
      <div role="alert">
        <p>Host error: {error.message}</p>
        <button type="button" disabled={isFetching} onClick={() => refetch()}>
          {isFetching ? 'Retrying' : 'Retry'}
        </button>
      </div>
    );

    it('shows the default error state without a host renderer', async () => {
      respondInOrder(['fail']);

      renderExplorer();

      expect(await screen.findByText('Failed to load traces')).toBeTruthy();
    });

    it('shows the host error state instead of the default one', async () => {
      respondInOrder(['fail']);

      renderExplorer({ renderError: hostError });

      expect(await screen.findByText(/Host error:/)).toBeTruthy();
      expect(screen.queryByText('Failed to load traces')).toBeNull();
    });

    it('re-fetches the list on retry and recovers once it succeeds', async () => {
      const { listRequests } = respondInOrder(['fail', 'ok']);
      renderExplorer({ renderError: hostError });

      fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

      expect(await screen.findByText('What is the weather in Paris?')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(listRequests()).toBe(2);
    });

    it('reports the retry as fetching when a refresh failed after traces loaded', async () => {
      const { release } = respondInOrder(['ok', 'fail', 'hold']);
      const { queryClient } = renderExplorer({ renderError: hostError });
      await screen.findByText('What is the weather in Paris?');
      await queryClient.refetchQueries({ queryKey: ['trace-query'] });

      fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

      expect(await screen.findByRole('button', { name: 'Retrying' })).toHaveProperty('disabled', true);
      release();
      expect(await screen.findByText('What is the weather in Paris?')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  describe('when a trace is open', () => {
    const openTrace = async (
      traceHref?: StudioTracesExplorerProps['traceHref'],
      navigate?: ComponentProps<typeof TestLinkProvider>['navigate'],
    ) => {
      setExplorerHandlers();
      const { queryClient } = renderExplorer(
        {
          initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather' },
          traceHref,
        },
        navigate,
      );
      await settle(queryClient);
      const dialog = await screen.findByRole('dialog', { name: 'Trace details' });
      await within(dialog).findByRole('button', { name: 'Download trace JSON' });
      return dialog;
    };

    it('opens the host trace page of the selected trace', async () => {
      const navigate = vi.fn();
      const dialog = await openTrace(traceId => `/observe/traces/${traceId}`, navigate);

      fireEvent.click(within(dialog).getByRole('button', { name: 'Open trace page' }));

      expect(navigate).toHaveBeenCalledWith('/observe/traces/trace-weather');
    });

    it('offers no trace page without traceHref', async () => {
      const dialog = await openTrace();

      expect(within(dialog).queryByRole('button', { name: 'Open trace page' })).toBeNull();
    });
  });

  describe('when a streamed trace is open on the timeline', () => {
    const openTimeline = async (tracesPage: typeof twoTracesPage) => {
      setExplorerHandlers(traceQueryCapabilities, tracesPage);
      const { queryClient } = renderExplorer({
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather', spanView: 'timeline' },
      });
      await settle(queryClient);
      const dialog = await screen.findByRole('dialog', { name: 'Trace details' });
      await within(dialog).findByLabelText('View details for span weather-agent');
      return dialog;
    };

    it('shows when the first chunk arrived and how long the model took to send it, from the listed row', async () => {
      const dialog = await openTimeline(firstChunkTracesPage);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Metrics' }));

      expect(within(dialog).getByRole('group', { name: 'Time to first chunk' }).textContent).toBe(
        'Time to first chunk400ms',
      );
      expect(within(dialog).getByRole('group', { name: 'Time to first token' }).textContent).toBe(
        'Time to first token150ms',
      );
    });

    it('shows neither when the trace is not in the list', async () => {
      const dialog = await openTimeline({ traces: [twoTracesPage.traces[1]], page: { next: null } });

      expect(within(dialog).queryByRole('button', { name: 'Metrics' })).toBeNull();
    });
  });

  describe('when a row is clicked', () => {
    it('emits the clicked trace as the next selection', async () => {
      setExplorerHandlers();
      const onChange = vi.fn<(next: TracesExplorerState) => void>();
      const { queryClient } = renderExplorer({ onChange });
      await settle(queryClient);

      fireEvent.click(traceRow('What is the weather in Paris'));

      expect(onChange.mock.calls.at(-1)?.[0].selection.traceId).toBe('trace-weather');
    });

    it('opens the trace details panel', async () => {
      setExplorerHandlers();
      const { queryClient } = renderExplorer();
      await settle(queryClient);

      fireEvent.click(traceRow('What is the weather in Paris'));

      expect(await screen.findByRole('dialog', { name: 'Trace details' })).toBeTruthy();
    });
  });

  describe('when the reader opens the full thread of an agent trace', () => {
    const openFullThread = async () => {
      setExplorerHandlers();
      server.use(
        http.get(`${TEST_BASE_URL}/api/observability/traces/light`, () => HttpResponse.json(weatherThreadLightTraces)),
        http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId`, () =>
          HttpResponse.json(weatherThreadTraceSpans),
        ),
      );
      const utils = renderExplorer();
      await settle(utils.queryClient);

      fireEvent.click(traceRow('What is the weather in Paris'));
      fireEvent.click(await screen.findByRole('button', { name: 'Open full thread' }));
      const threadDialog = await screen.findByRole('dialog', { name: 'Thread weather-thread' });
      return { ...utils, threadDialog };
    };

    it('stacks the thread in its own drawer above the trace drawer', async () => {
      const { threadDialog } = await openFullThread();

      expect(threadDialog.getAttribute('data-depth')).toBe('2');
      expect(screen.getByRole('dialog', { name: 'Trace details', hidden: true })).toBeTruthy();
    });

    it('closes only the thread with "Back to trace"', async () => {
      await openFullThread();

      fireEvent.click(screen.getByRole('button', { name: 'Back to trace' }));

      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread weather-thread' })).toBeNull());
      expect(screen.getByRole('dialog', { name: 'Trace details' })).toBeTruthy();
    });

    it('closes only the thread on Escape', async () => {
      const { threadDialog } = await openFullThread();

      fireEvent.keyDown(threadDialog, { key: 'Escape' });

      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread weather-thread' })).toBeNull());
      expect(screen.getByRole('dialog', { name: 'Trace details' })).toBeTruthy();
    });
  });

  describe('when the reader opens and closes the full thread', () => {
    it('hands the host a selection with the thread open, then one without it', async () => {
      setThreadHandlers();
      const onChange = vi.fn<(next: TracesExplorerState) => void>();
      const { queryClient } = renderExplorer({ onChange });
      await settle(queryClient);

      fireEvent.click(traceRow('What is the weather in Paris'));
      fireEvent.click(await screen.findByRole('button', { name: 'Open full thread' }));
      const opened = onChange.mock.calls.at(-1)?.[0].selection;
      fireEvent.click(await screen.findByRole('button', { name: 'Back to trace' }));
      const closed = onChange.mock.calls.at(-1)?.[0].selection;

      expect([opened?.threadOpen, closed?.threadOpen]).toEqual([true, undefined]);
    });
  });

  describe('when the host restores a selection with the thread open', () => {
    it('opens the thread above the trace drawer', async () => {
      setThreadHandlers();
      const { queryClient } = renderExplorer({
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather', threadOpen: true },
      });
      await settle(queryClient);

      const threadDialog = await screen.findByRole('dialog', { name: 'Thread weather-thread' });
      expect(threadDialog.getAttribute('data-depth')).toBe('2');
    });
  });

  describe('when a host link in the thread moves to another trace, and the reader then returns', () => {
    // The drawers are modal: while the thread is open, only the host's own links (Studio's score links in
    // the thread) can change the selection. The thread belonged to the trace the reader left.
    const followHostLinkOutOfThread = async () => {
      setThreadHandlers();
      const onChange = vi.fn<(next: TracesExplorerState) => void>();
      const utils = renderExplorer({
        onChange,
        tabs: (
          <HostSelectionLink
            label="Open the weather trace"
            selection={{ ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather' }}
          />
        ),
        panelProps: {
          thread: (
            <HostSelectionLink
              label="Open the booking trace"
              selection={{ ...EMPTY_TRACES_SELECTION, traceId: 'trace-booking' }}
            />
          ),
        },
      });
      await settle(utils.queryClient);
      fireEvent.click(traceRow('What is the weather in Paris'));
      fireEvent.click(await screen.findByRole('button', { name: 'Open full thread' }));
      const threadDialog = await screen.findByRole('dialog', { name: 'Thread weather-thread' });
      fireEvent.click(within(threadDialog).getByRole('button', { name: 'Open the booking trace' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Thread weather-thread' })).toBeNull());
      await settle(utils.queryClient);
      return { ...utils, onChange };
    };

    it('keeps the thread closed when the reader steps back with "Go to previous trace"', async () => {
      const { queryClient, onChange } = await followHostLinkOutOfThread();

      fireEvent.click(screen.getByRole('button', { name: 'Go to previous trace' }));
      await settle(queryClient);

      expect(onChange.mock.calls.at(-1)?.[0].selection.traceId).toBe('trace-weather');
      expect(screen.queryByRole('dialog', { name: 'Thread weather-thread' })).toBeNull();
    });

    it('keeps the thread closed when a host link opens the first trace again', async () => {
      const { queryClient } = await followHostLinkOutOfThread();

      // The trace drawer is modal: the page's own links are aria-hidden, so they have no accessible name.
      fireEvent.click(screen.getByText('Open the weather trace'));
      await settle(queryClient);

      expect(screen.queryByRole('dialog', { name: 'Thread weather-thread' })).toBeNull();
      expect(traceDialog()).toBeTruthy();
    });
  });

  describe('when a trace opens, the drawer width follows its entity', () => {
    const openDrawerSize = async (tracesPage: typeof twoTracesPage) => {
      setExplorerHandlers(traceQueryCapabilities, tracesPage);
      const { queryClient } = renderExplorer();
      await settle(queryClient);

      fireEvent.click(traceRow('What is the weather in Paris'));

      const dialog = await screen.findByRole('dialog', { name: 'Trace details' });
      return dialog.closest('[data-slot="data-panel-popup"]')?.getAttribute('data-size');
    };

    it('opens an agent trace wide, to fit the Messages column', async () => {
      expect(await openDrawerSize(twoTracesPage)).toBe('wide');
    });

    it('opens a workflow trace at half width', async () => {
      expect(await openDrawerSize(workflowTracesPage)).toBe('half');
    });
  });

  describe('when a span opens, the drawer grows one size from its entity width', () => {
    const openSpanDrawerSize = async (tracesPage: typeof twoTracesPage) => {
      setExplorerHandlers(traceQueryCapabilities, tracesPage);
      const { queryClient } = renderExplorer({
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather', spanId: 'span-weather' },
      });
      await settle(queryClient);

      const dialog = await screen.findByRole('dialog', { name: 'Trace details' });
      return dialog.closest('[data-slot="data-panel-popup"]')?.getAttribute('data-size');
    };

    it('opens an agent trace full width', async () => {
      expect(await openSpanDrawerSize(twoTracesPage)).toBe('full');
    });

    it('opens a workflow trace wide', async () => {
      expect(await openSpanDrawerSize(workflowTracesPage)).toBe('wide');
    });
  });

  describe('when the host draws its own span view and the open trace has no spans yet', () => {
    /** A host's own span view, e.g. one that pages the spans in: it is drawn whatever spans the trace holds so far. */
    function PagedSpansView() {
      return <p>Paged span view</p>;
    }

    it('draws the host view', async () => {
      setExplorerHandlers();
      server.use(
        http.get(`${TEST_BASE_URL}/api/observability/traces/trace-weather`, () =>
          HttpResponse.json(weatherTraceWithoutSpans),
        ),
      );
      const { queryClient } = renderExplorer({
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather' },
        panelProps: { spans: <PagedSpansView /> },
      });
      await settle(queryClient);

      const dialog = await screen.findByRole('dialog', { name: 'Trace details' });
      expect(within(dialog).getByText('Paged span view')).not.toBeNull();
    });
  });

  describe('when the URL opens a span the loaded spans do not hold', () => {
    it('shows the span from its own record', async () => {
      setExplorerHandlers();
      server.use(
        http.get(`${TEST_BASE_URL}/api/observability/traces/trace-weather/spans/span-weather-tool`, () =>
          HttpResponse.json(weatherToolSpan),
        ),
      );
      const { queryClient } = renderExplorer({
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather', spanId: 'span-weather-tool' },
      });
      await settle(queryClient);

      const dialog = await screen.findByRole('dialog', { name: 'Trace details' });
      expect(await within(dialog).findByRole('region', { name: 'get-weather' })).not.toBeNull();
    });
  });

  describe('when the URL opens a span the trace does not have', () => {
    it('says the span was not found', async () => {
      setExplorerHandlers();
      server.use(
        http.get(
          `${TEST_BASE_URL}/api/observability/traces/trace-weather/spans/span-gone`,
          () => new HttpResponse(null, { status: 404 }),
        ),
      );
      const { queryClient } = renderExplorer({
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather', spanId: 'span-gone' },
      });
      await settle(queryClient);

      const dialog = await screen.findByRole('dialog', { name: 'Trace details' });
      expect(await within(dialog).findByText('Span not found.')).not.toBeNull();
    });
  });

  describe('when a filter changes while a trace is open', () => {
    const editDatePreset = async () => {
      setExplorerHandlers();
      const onChange = vi.fn<(next: TracesExplorerState) => void>();
      const { queryClient } = renderExplorer({
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather' },
        onChange,
      });
      await settle(queryClient);
      await screen.findByRole('dialog', { name: 'Trace details' });
      onChange.mockClear();

      fireEvent.click(within(getTimeRange()).getByRole('button', { name: 'Last 7 days', hidden: true }));
      fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Last 24 hours', hidden: true }));
      return { onChange };
    };

    it('emits the new filters and an empty selection in a single change', async () => {
      const { onChange } = await editDatePreset();

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange.mock.calls[0]?.[0].filters).toEqual(expect.objectContaining({ datePreset: 'last-24h' }));
      expect(onChange.mock.calls[0]?.[0].selection).toEqual(EMPTY_TRACES_SELECTION);
    });

    it('closes the trace details panel', async () => {
      await editDatePreset();

      await waitFor(() => expect(traceDialog()).toBeNull());
    });
  });

  describe('when a custom range is switched to a preset', () => {
    // The picker reports the preset, then trailing `onDateChange` calls in the same handler.
    const switchToPreset = async () => {
      setExplorerHandlers();
      const onChange = vi.fn<(next: TracesExplorerState) => void>();
      const { queryClient } = renderExplorer({
        initialFilters: {
          ...DEFAULT_TRACES_FILTERS,
          datePreset: 'custom',
          dateFrom: new Date('2026-01-01T00:00:00Z'),
          dateTo: new Date('2026-01-02T00:00:00Z'),
        },
        onChange,
      });
      await settle(queryClient);

      fireEvent.click(within(getTimeRange()).getByRole('button', { name: /\u2013/, hidden: true }));
      fireEvent.click(await screen.findByRole('button', { name: /Presets/, hidden: true }));
      fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Last 24 hours', hidden: true }));
      return { onChange };
    };

    it('keeps the preset', async () => {
      const { onChange } = await switchToPreset();

      expect(onChange.mock.calls.at(-1)?.[0].filters.datePreset).toBe('last-24h');
    });

    it('drops the custom dates', async () => {
      const { onChange } = await switchToPreset();

      const last = onChange.mock.calls.at(-1)?.[0].filters;
      expect(last?.dateFrom).toBeUndefined();
      expect(last?.dateTo).toBeUndefined();
    });
  });

  describe('when the time range differs from the default', () => {
    const renderWithRange = async (filters: Partial<TracesFilters>) => {
      setExplorerHandlers();
      const onChange = vi.fn<(next: TracesExplorerState) => void>();
      const { queryClient } = renderExplorer({ initialFilters: { ...DEFAULT_TRACES_FILTERS, ...filters }, onChange });
      await settle(queryClient);
      return { onChange };
    };

    it('resets a custom range to the default preset', async () => {
      const { onChange } = await renderWithRange({
        datePreset: 'custom',
        dateFrom: new Date('2026-01-01T00:00:00Z'),
        dateTo: new Date('2026-01-02T00:00:00Z'),
      });

      fireEvent.click(within(getTimeRange()).getByRole('button', { name: 'Reset time range' }));

      const last = onChange.mock.calls.at(-1)?.[0].filters;
      expect(last?.datePreset).toBe(DEFAULT_TRACES_FILTERS.datePreset);
      expect(last?.dateFrom).toBeUndefined();
      expect(last?.dateTo).toBeUndefined();
      expect(await within(getTimeRange()).findByRole('button', { name: 'Last 7 days' })).toBeTruthy();
      expect(within(getTimeRange()).queryByRole('button', { name: 'Reset time range' })).toBeNull();
    });

    it('offers no reset on another preset', async () => {
      await renderWithRange({ datePreset: 'last-24h' });

      expect(within(getTimeRange()).queryByRole('button', { name: 'Reset time range' })).toBeNull();
    });

    it('offers no reset on the default preset', async () => {
      await renderWithRange({});

      expect(within(getTimeRange()).queryByRole('button', { name: 'Reset time range' })).toBeNull();
    });
  });

  describe('when a scope is given', () => {
    const renderScoped = async (onChange?: (next: TracesExplorerState) => void) => {
      setExplorerHandlers();
      const result = renderExplorer({
        scope: { entityId: 'weather-agent', entityType: 'agent' },
        initialFilters: {
          ...DEFAULT_TRACES_FILTERS,
          tokens: [...SCOPE_TOKENS, { fieldId: 'traceId', value: 'trace-a' }],
        },
        onChange,
      });
      await settle(result.queryClient);
      return result;
    };

    it('does not render chips for the scope fields', async () => {
      await renderScoped();

      expect(getFilterChips().map(chip => chip.textContent)).toEqual(['Trace IDistrace-a']);
    });

    it('sends the scope predicate in the trace query', async () => {
      await renderScoped();

      expect(JSON.stringify(onTraceQuery.mock.calls.at(-1)?.[0])).toContain('weather-agent');
    });

    it('keeps the scope tokens after Clear filters', async () => {
      const onChange = vi.fn<(next: TracesExplorerState) => void>();
      await renderScoped(onChange);

      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));

      expect(onChange.mock.calls.at(-1)?.[0].filters.tokens).toEqual(SCOPE_TOKENS);
    });

    it('does not count the scope tokens as applied filters', async () => {
      function FiltersAppliedProbe() {
        const { contentFiltersApplied } = useTracesFilters();
        return <output aria-label="content filters applied">{String(contentFiltersApplied)}</output>;
      }
      setExplorerHandlers();
      const result = renderExplorer({
        scope: { entityId: 'weather-agent', entityType: 'agent' },
        initialFilters: { ...DEFAULT_TRACES_FILTERS, tokens: SCOPE_TOKENS },
        tabs: <FiltersAppliedProbe />,
      });
      await settle(result.queryClient);

      expect(screen.getByLabelText('content filters applied').textContent).toBe('false');
    });
  });

  describe('when the server records trace outcomes', () => {
    const lastWhere = () => (onTraceQuery.mock.calls.at(-1)?.[0] as { where?: unknown } | undefined)?.where;

    it('shows each root outcome, and the error status where none was recorded', async () => {
      setExplorerHandlers(outcomeCapabilities, outcomeTracesPage);

      renderExplorer();

      const limited = await screen.findByRole('button', { name: /What is the weather in Paris\?/ });
      expect(within(limited).getByText('Limit')).toBeTruthy();
      expect(within(limited).getByText('max_steps')).toBeTruthy();
      expect(within(traceRow('Book a table for two')).getByText('ERR')).toBeTruthy();
    });

    it('sends outcome and missing-stop-reason filters in the trace query', async () => {
      setExplorerHandlers(outcomeCapabilities, outcomeTracesPage);

      const { queryClient } = renderExplorer({
        initialFilters: {
          ...DEFAULT_TRACES_FILTERS,
          tokens: [
            { fieldId: 'outcome', value: 'limit' },
            { fieldId: 'stopReason', operatorId: 'notExists', value: '' },
          ],
        },
      });
      await settle(queryClient);

      expect(lastWhere()).toEqual({
        op: 'and',
        args: [
          { op: 'eq', left: { path: 'outcome' }, right: { literal: 'limit' } },
          { op: 'notExists', path: 'stopReason' },
        ],
      });
    });

    it('offers the Outcome filter with a not-recorded operator', async () => {
      setExplorerHandlers(outcomeCapabilities, outcomeTracesPage);
      const { queryClient } = renderExplorer();
      await settle(queryClient);
      const input = () => screen.getByRole('combobox', { name: 'Add filter' });

      input().focus();
      fireEvent.change(input(), { target: { value: 'Outcome' } });
      await screen.findByRole('option', { name: 'Outcome' });
      fireEvent.keyDown(input(), { key: 'Enter' });

      expect(await screen.findByRole('option', { name: 'is not recorded' })).toBeTruthy();
    });
  });

  describe('when the server cannot filter on trace outcomes', () => {
    it('does not send outcome tokens in the trace query', async () => {
      setExplorerHandlers(traceQueryCapabilities, outcomeTracesPage);

      const { queryClient } = renderExplorer({
        initialFilters: { ...DEFAULT_TRACES_FILTERS, tokens: [{ fieldId: 'outcome', value: 'limit' }] },
      });
      await settle(queryClient);

      expect(onTraceQuery).toHaveBeenCalled();
      expect(JSON.stringify(onTraceQuery.mock.calls.at(-1)?.[0])).not.toContain('outcome');
    });
  });

  describe('when the server lacks root-duration support', () => {
    it('does not send a duration token in the trace query', async () => {
      setExplorerHandlers(noRootDurationCapabilities);

      const { queryClient } = renderExplorer({
        initialFilters: {
          ...DEFAULT_TRACES_FILTERS,
          tokens: [{ fieldId: 'durationMs', operatorId: 'gt', value: '1000' }],
        },
      });
      await settle(queryClient);

      expect(onTraceQuery).toHaveBeenCalled();
      expect(JSON.stringify(onTraceQuery.mock.calls.at(-1)?.[0])).not.toContain('durationMs');
    });

    describe('and a filter group holds a duration condition', () => {
      const durationGroup = {
        id: 'group-duration',
        logic: 'or' as const,
        nodes: [
          { fieldId: 'durationMs', operatorId: 'gt', value: '1000' },
          { fieldId: 'status', operatorId: 'is', value: 'error' },
        ],
      };
      const renderWithGroup = async (onChange?: (next: TracesExplorerState) => void) => {
        setExplorerHandlers(noRootDurationCapabilities);
        const rendered = renderExplorer({
          onChange,
          initialFilters: { ...DEFAULT_TRACES_FILTERS, groups: [durationGroup] },
        });
        await settle(rendered.queryClient);
        return rendered;
      };

      it('leaves the duration condition out of the trace query', async () => {
        await renderWithGroup();

        const body = JSON.stringify(onTraceQuery.mock.calls.at(-1)?.[0]);
        expect(body).not.toContain('durationMs');
        expect(body).toContain('error');
      });

      it('still shows the duration condition in the filter bar', async () => {
        await renderWithGroup();

        expect(screen.getByRole('group', { name: 'Advanced filter, 2 conditions' })).toBeTruthy();
      });

      it('keeps the group in the host value when another filter is edited', async () => {
        const onChange = vi.fn<(next: TracesExplorerState) => void>();
        await renderWithGroup(onChange);

        fireEvent.click(within(getTimeRange()).getByRole('button', { name: 'Last 7 days', hidden: true }));
        fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Last 24 hours', hidden: true }));

        expect(onChange.mock.calls.at(-1)?.[0].filters).toMatchObject({
          datePreset: 'last-24h',
          groups: [durationGroup],
        });
      });
    });
  });

  describe('when the filters hold time to first chunk and time to first token conditions', () => {
    const streamingTokens = [
      { fieldId: 'timeToFirstChunkMs', operatorId: 'gt', value: '400' },
      { fieldId: 'spans.timeToFirstTokenMs', operatorId: 'lte', value: '600' },
    ];
    const renderWithStreamingFilters = async (capabilities?: GetObservabilityCapabilitiesResponse) => {
      setExplorerHandlers(capabilities);
      const { queryClient } = renderExplorer({
        initialFilters: { ...DEFAULT_TRACES_FILTERS, tokens: streamingTokens },
      });
      await settle(queryClient);
      return JSON.stringify(onTraceQuery.mock.calls.at(-1)?.[0]);
    };

    it('sends both conditions when the store records both', async () => {
      const body = await renderWithStreamingFilters();

      expect(body).toContain('timeToFirstChunkMs');
      expect(body).toContain('timeToFirstTokenMs');
    });

    it('leaves out the time to first token condition when the store does not record it', async () => {
      const body = await renderWithStreamingFilters(noTimeToFirstTokenCapabilities);

      expect(body).toContain('timeToFirstChunkMs');
      expect(body).not.toContain('timeToFirstTokenMs');
    });

    it('leaves out the time to first chunk condition when the store does not record it', async () => {
      const body = await renderWithStreamingFilters(noTimeToFirstChunkCapabilities);

      expect(body).not.toContain('timeToFirstChunkMs');
      expect(body).toContain('timeToFirstTokenMs');
    });
  });

  describe('when metricsSupport is unsupported', () => {
    const renderUnsupported = async () => {
      setExplorerHandlers();
      const result = renderExplorer({ metricsSupport: { supported: false } });
      await settle(result.queryClient);
      return result;
    };

    it('does not render usage columns', async () => {
      await renderUnsupported();

      expect(screen.queryByText('Input tokens')).toBeNull();
    });

    it('does not request usage', async () => {
      await renderUnsupported();

      expect(onUsageRequest).not.toHaveBeenCalled();
    });

    it('explains why usage columns are unavailable in the columns menu', async () => {
      await renderUnsupported();

      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

      expect(await screen.findByText('This observability store does not support token and cost metrics.')).toBeTruthy();
    });
  });

  describe('when the stored columns include time to first chunk', () => {
    const renderWithTimeToFirstChunk = async (
      capabilities: GetObservabilityCapabilitiesResponse,
      props: HarnessProps = {},
    ) => {
      localStorage.setItem(
        TRACE_COLUMN_STORAGE_KEY,
        serializeTraceColumnPreferences({
          visibleColumns: ['input', 'timeToFirstChunk'],
          customColumns: [],
          metadataKeys: [],
        }),
      );
      setExplorerHandlers(capabilities, streamedTracesPage);
      const result = renderExplorer(props);
      await settle(result.queryClient);
      return result;
    };
    const requestedOrders = () => onTraceQuery.mock.calls.map(([body]) => (body as { orderBy?: unknown }).orderBy);

    it('shows how long each root took to stream its first chunk', async () => {
      await renderWithTimeToFirstChunk(traceQueryCapabilities);

      expect(screen.getByText('TTFC')).toBeTruthy();
      expect(within(traceRow('What is the weather in Paris?')).getByText('412ms')).toBeTruthy();
      expect(within(traceRow('Book a table for two')).queryByText(/ms$/)).toBeNull();
    });

    it('sorts the list by it, fastest first, when its header is clicked', async () => {
      await renderWithTimeToFirstChunk(traceQueryCapabilities);
      onTraceQuery.mockClear();

      fireEvent.click(screen.getByRole('button', { name: 'Time to first chunk, not sorted, sort ascending' }));

      await waitFor(() =>
        expect(onTraceQuery.mock.calls.at(-1)?.[0]).toMatchObject({
          orderBy: [{ field: 'timeToFirstChunkMs', direction: 'asc' }],
        }),
      );
      expect(
        screen.getByRole('button', { name: 'Time to first chunk, sorted ascending, sort descending' }),
      ).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Start, not sorted, sort ascending' })).toBeTruthy();
    });

    it('flips to slowest first on a second click, and hands the order back to Start when Start is clicked', async () => {
      await renderWithTimeToFirstChunk(traceQueryCapabilities);

      fireEvent.click(screen.getByRole('button', { name: 'Time to first chunk, not sorted, sort ascending' }));
      fireEvent.click(
        await screen.findByRole('button', { name: 'Time to first chunk, sorted ascending, sort descending' }),
      );

      await waitFor(() =>
        expect(onTraceQuery.mock.calls.at(-1)?.[0]).toMatchObject({
          orderBy: [{ field: 'timeToFirstChunkMs', direction: 'desc' }],
        }),
      );

      fireEvent.click(screen.getByRole('button', { name: 'Start, not sorted, sort ascending' }));

      await waitFor(() =>
        expect(onTraceQuery.mock.calls.at(-1)?.[0]).toMatchObject({
          orderBy: [{ field: 'startedAt', direction: 'asc' }],
        }),
      );
      expect(screen.getByRole('button', { name: 'Time to first chunk, not sorted, sort ascending' })).toBeTruthy();
    });

    describe('and the store records it but cannot sort by it', () => {
      it('shows the column without a sort control', async () => {
        await renderWithTimeToFirstChunk(noTimeToFirstChunkSortCapabilities);

        expect(screen.getByText('TTFC')).toBeTruthy();
        expect(within(traceRow('What is the weather in Paris?')).getByText('412ms')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /^Time to first chunk,/ })).toBeNull();
      });

      it("lists newest first instead of the host's sort, without rewriting it", async () => {
        const onSortChange = vi.fn<(next: TracesSort) => void>();
        await renderWithTimeToFirstChunk(noTimeToFirstChunkSortCapabilities, {
          initialSort: { field: 'timeToFirstChunkMs', direction: 'asc' },
          onSortChange,
        });

        expect(requestedOrders()).toEqual([[{ field: 'startedAt', direction: 'desc' }]]);
        expect(screen.getByRole('button', { name: 'Start, sorted descending, sort ascending' })).toBeTruthy();
        expect(onSortChange).not.toHaveBeenCalled();
      });
    });

    describe('and the host sorts by it while the column is hidden', () => {
      it("lists newest first instead of sorting by a column that isn't shown", async () => {
        localStorage.setItem(
          TRACE_COLUMN_STORAGE_KEY,
          serializeTraceColumnPreferences({ visibleColumns: ['input'], customColumns: [], metadataKeys: [] }),
        );
        setExplorerHandlers(traceQueryCapabilities, streamedTracesPage);
        const { queryClient } = renderExplorer({ initialSort: { field: 'timeToFirstChunkMs', direction: 'asc' } });
        await settle(queryClient);

        expect(requestedOrders()).toEqual([[{ field: 'startedAt', direction: 'desc' }]]);
        expect(screen.getByRole('button', { name: 'Start, sorted descending, sort ascending' })).toBeTruthy();
      });
    });

    describe('and the store does not record it', () => {
      it('drops the column rather than showing one that is always empty', async () => {
        await renderWithTimeToFirstChunk(noTimeToFirstChunkCapabilities);

        expect(screen.queryByText('TTFC')).toBeNull();
        expect(within(traceRow('What is the weather in Paris?')).queryByText('412ms')).toBeNull();
      });

      it('does not offer it in the columns menu', async () => {
        await renderWithTimeToFirstChunk(noTimeToFirstChunkCapabilities);

        fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

        expect(await screen.findByRole('menuitemcheckbox', { name: 'Duration' })).toBeTruthy();
        expect(screen.queryByRole('menuitemcheckbox', { name: 'Time to first chunk' })).toBeNull();
      });

      it("lists newest first instead of the host's sort", async () => {
        await renderWithTimeToFirstChunk(noTimeToFirstChunkCapabilities, {
          initialSort: { field: 'timeToFirstChunkMs', direction: 'desc' },
        });

        expect(requestedOrders()).toEqual([[{ field: 'startedAt', direction: 'desc' }]]);
      });
    });
  });

  describe('when the stored columns include time to first token', () => {
    const renderWithTimeToFirstToken = async (
      capabilities: GetObservabilityCapabilitiesResponse,
      props: HarnessProps = {},
      visibleColumns: TraceColumnPreferences['visibleColumns'] = ['input', 'timeToFirstToken'],
    ) => {
      localStorage.setItem(
        TRACE_COLUMN_STORAGE_KEY,
        serializeTraceColumnPreferences({ visibleColumns, customColumns: [], metadataKeys: [] }),
      );
      setExplorerHandlers(capabilities, streamedTracesPage);
      const result = renderExplorer(props);
      await settle(result.queryClient);
      return result;
    };
    const requestedOrders = () => onTraceQuery.mock.calls.map(([body]) => (body as { orderBy?: unknown }).orderBy);

    it("shows how long each root's model took to produce its first token", async () => {
      await renderWithTimeToFirstToken(traceQueryCapabilities);

      expect(screen.getByText('TTFT')).toBeTruthy();
      expect(within(traceRow('What is the weather in Paris?')).getByText('538ms')).toBeTruthy();
      expect(within(traceRow('Book a table for two')).queryByText(/ms$/)).toBeNull();
    });

    it('sorts the list by it, fastest first, when its header is clicked', async () => {
      await renderWithTimeToFirstToken(traceQueryCapabilities);
      onTraceQuery.mockClear();

      fireEvent.click(screen.getByRole('button', { name: 'Time to first token, not sorted, sort ascending' }));

      await waitFor(() =>
        expect(onTraceQuery.mock.calls.at(-1)?.[0]).toMatchObject({
          orderBy: [{ field: 'timeToFirstTokenMs', direction: 'asc' }],
        }),
      );
      expect(
        screen.getByRole('button', { name: 'Time to first token, sorted ascending, sort descending' }),
      ).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Start, not sorted, sort ascending' })).toBeTruthy();
    });

    it('moves the order from time to first chunk to time to first token when both columns are shown', async () => {
      await renderWithTimeToFirstToken(traceQueryCapabilities, {}, ['input', 'timeToFirstChunk', 'timeToFirstToken']);

      fireEvent.click(screen.getByRole('button', { name: 'Time to first chunk, not sorted, sort ascending' }));
      await waitFor(() =>
        expect(onTraceQuery.mock.calls.at(-1)?.[0]).toMatchObject({
          orderBy: [{ field: 'timeToFirstChunkMs', direction: 'asc' }],
        }),
      );

      fireEvent.click(screen.getByRole('button', { name: 'Time to first token, not sorted, sort ascending' }));

      await waitFor(() =>
        expect(onTraceQuery.mock.calls.at(-1)?.[0]).toMatchObject({
          orderBy: [{ field: 'timeToFirstTokenMs', direction: 'asc' }],
        }),
      );
      expect(screen.getByRole('button', { name: 'Time to first chunk, not sorted, sort ascending' })).toBeTruthy();
    });

    describe('and the store records it but cannot sort by it', () => {
      it('shows the column without a sort control', async () => {
        await renderWithTimeToFirstToken(noTimeToFirstTokenSortCapabilities);

        expect(screen.getByText('TTFT')).toBeTruthy();
        expect(within(traceRow('What is the weather in Paris?')).getByText('538ms')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /^Time to first token,/ })).toBeNull();
      });

      it("lists newest first instead of the host's sort, without rewriting it", async () => {
        const onSortChange = vi.fn<(next: TracesSort) => void>();
        await renderWithTimeToFirstToken(noTimeToFirstTokenSortCapabilities, {
          initialSort: { field: 'timeToFirstTokenMs', direction: 'asc' },
          onSortChange,
        });

        expect(requestedOrders()).toEqual([[{ field: 'startedAt', direction: 'desc' }]]);
        expect(screen.getByRole('button', { name: 'Start, sorted descending, sort ascending' })).toBeTruthy();
        expect(onSortChange).not.toHaveBeenCalled();
      });
    });

    describe('and the host sorts by it while the column is hidden', () => {
      it("lists newest first instead of sorting by a column that isn't shown", async () => {
        await renderWithTimeToFirstToken(
          traceQueryCapabilities,
          { initialSort: { field: 'timeToFirstTokenMs', direction: 'asc' } },
          ['input'],
        );

        expect(requestedOrders()).toEqual([[{ field: 'startedAt', direction: 'desc' }]]);
      });
    });

    describe('and the store does not record it', () => {
      it('drops the column rather than showing one that is always empty', async () => {
        await renderWithTimeToFirstToken(noTimeToFirstTokenCapabilities);

        expect(screen.queryByText('TTFT')).toBeNull();
        expect(within(traceRow('What is the weather in Paris?')).queryByText('538ms')).toBeNull();
      });

      it('does not offer it in the columns menu', async () => {
        await renderWithTimeToFirstToken(noTimeToFirstTokenCapabilities);

        fireEvent.click(screen.getByRole('button', { name: 'Columns' }));

        expect(await screen.findByRole('menuitemcheckbox', { name: 'Time to first chunk' })).toBeTruthy();
        expect(screen.queryByRole('menuitemcheckbox', { name: 'Time to first token' })).toBeNull();
      });
    });
  });

  describe('when the selected trace is in the list', () => {
    it('shows its usage in the panel from the list usage request', async () => {
      setExplorerHandlers();

      const { queryClient } = renderExplorer({
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather' },
      });
      await settle(queryClient);

      const dialog = await screen.findByRole('dialog', { name: 'Trace details' });
      await waitFor(() => expect(within(dialog).getByText('1.23K')).toBeTruthy());
      expect(onUsageRequest).toHaveBeenCalledTimes(1);
    });
  });
  describe('when the host turns the trace query API off', () => {
    const renderWithoutTraceQuery = async () => {
      setExplorerHandlers();
      const result = renderExplorer({ features: { traceQuery: false } });
      await settle(result.queryClient);
      return result;
    };

    it('lists traces through the legacy endpoint', async () => {
      await renderWithoutTraceQuery();

      expect(onLightListRequest).toHaveBeenCalled();
    });

    it('does not send a trace query', async () => {
      await renderWithoutTraceQuery();

      expect(onTraceQuery).not.toHaveBeenCalled();
    });
  });

  it('does not carry a feedback draft into another selected trace', async () => {
    setExplorerHandlers();
    const { queryClient } = renderExplorer();
    await settle(queryClient);
    fireEvent.click(traceRow('What is the weather in Paris'));
    const panel = within(await screen.findByRole('dialog', { name: 'Trace details' }));
    fireEvent.click(await panel.findByRole('tab', { name: /Feedback/ }));
    // Visit both traces first, so navigation reuses cached spans without a loading unmount.
    fireEvent.click(panel.getByRole('button', { name: 'Go to next trace' }));
    await settle(queryClient);
    fireEvent.click(panel.getByRole('button', { name: 'Go to previous trace' }));
    await settle(queryClient);
    fireEvent.click(await panel.findByRole('tab', { name: /Feedback/ }));
    fireEvent.change(await panel.findByPlaceholderText('Leave feedback'), { target: { value: 'Weather draft' } });
    fireEvent.click(panel.getByRole('button', { name: 'Go to next trace' }));
    await settle(queryClient);
    fireEvent.click(await panel.findByRole('tab', { name: /Feedback/ }));
    expect(panel.getByRole<HTMLInputElement>('textbox', { name: 'Leave feedback' }).value).toBe('');
  });

  it('forwards host feedback write options into the trace composer', async () => {
    setExplorerHandlers();
    const onPost = vi.fn<(body: unknown) => void>();
    server.use(
      http.post(`${TEST_BASE_URL}/api/observability/feedback`, async ({ request }) => {
        onPost(await request.json());
        return HttpResponse.json({ success: true });
      }),
    );
    renderExplorer({
      initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather' },
      feedbackOptions: { contextMode: 'resolve', feedbackUserId: null, allowDelete: false, allowReview: false },
    });
    const panel = within(await screen.findByRole('dialog', { name: 'Trace details' }));
    fireEvent.click(await panel.findByRole('tab', { name: /Feedback/ }));
    await panel.findByText('No feedback yet');
    fireEvent.change(panel.getByPlaceholderText('Leave feedback'), { target: { value: 'Explorer note' } });
    fireEvent.click(panel.getByRole('button', { name: 'Send feedback' }));
    await waitFor(() =>
      expect(onPost).toHaveBeenCalledWith({
        contextMode: 'resolve',
        feedback: expect.objectContaining({ traceId: 'trace-weather', feedbackUserId: null, value: 'Explorer note' }),
      }),
    );
  });

  describe('when the host turns feedback off', () => {
    it('does not request feedback for the open trace', async () => {
      setExplorerHandlers();

      const { queryClient } = renderExplorer({
        features: { feedback: false },
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather' },
      });
      await settle(queryClient);
      await screen.findByRole('dialog', { name: 'Trace details' });

      expect(onFeedbackRequest).not.toHaveBeenCalled();
    });
  });

  describe('when the server supports span queries and the host turns them on', () => {
    it('lets the host offer the spans view', async () => {
      setExplorerHandlers();

      const { queryClient } = renderExplorer({ features: { spanQuery: true } });
      await settle(queryClient);

      expect(screen.getByRole('link', { name: 'Spans view' })).toBeTruthy();
    });
  });

  describe('when the server does not support span queries', () => {
    it('keeps the spans view hidden', async () => {
      setExplorerHandlers(noSpanQueryCapabilities);

      const { queryClient } = renderExplorer({ features: { spanQuery: true } });
      await settle(queryClient);

      expect(screen.queryByRole('link', { name: 'Spans view' })).toBeNull();
    });
  });

  describe('when the host does not turn span queries on', () => {
    it('keeps the spans view hidden', async () => {
      setExplorerHandlers();

      const { queryClient } = renderExplorer();
      await settle(queryClient);

      expect(screen.queryByRole('link', { name: 'Spans view' })).toBeNull();
    });
  });

  describe('when the host turns the span query API off', () => {
    it('keeps the spans view hidden', async () => {
      setExplorerHandlers();

      const { queryClient } = renderExplorer({ features: { spanQuery: false } });
      await settle(queryClient);

      expect(screen.queryByRole('link', { name: 'Spans view' })).toBeNull();
    });
  });

  describe('when the server supports thread rows and the host turns thread queries on', () => {
    it('lets the host offer the threads view', async () => {
      setExplorerHandlers();

      const { queryClient } = renderExplorer({ features: { threadQuery: true } });
      await settle(queryClient);

      expect(screen.getByRole('link', { name: 'Threads view' })).toBeTruthy();
    });
  });

  describe('when the server does not support thread rows', () => {
    it('keeps the threads view hidden', async () => {
      setExplorerHandlers(noThreadRowsCapabilities);

      const { queryClient } = renderExplorer({ features: { threadQuery: true } });
      await settle(queryClient);

      expect(screen.queryByRole('link', { name: 'Threads view' })).toBeNull();
    });
  });

  describe('when the host does not turn thread queries on', () => {
    it('keeps the threads view hidden', async () => {
      setExplorerHandlers();

      const { queryClient } = renderExplorer({ features: { spanQuery: true } });
      await settle(queryClient);

      expect(screen.queryByRole('link', { name: 'Threads view' })).toBeNull();
    });
  });

  describe('when the filters match the host baseline', () => {
    it('reports no applied filters', async () => {
      setExplorerHandlers(traceQueryCapabilities, emptyTracesPage);
      const baseline: TracesFilters = { ...DEFAULT_TRACES_FILTERS, datePreset: 'last-24h' };

      const { queryClient } = renderExplorer({
        baselineFilters: baseline,
        initialFilters: baseline,
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather' },
      });
      await settle(queryClient);

      expect(await screen.findByText('No traces found yet')).toBeTruthy();
    });
  });

  describe('when the host composes the time range chip with its own presets', () => {
    it('only offers those presets', async () => {
      setExplorerHandlers();
      const { queryClient } = renderExplorer({
        initialFilters: { ...DEFAULT_TRACES_FILTERS, datePreset: 'last-24h' },
        filterBar: (
          <TracesExplorer.FilterBar>
            <TracesExplorer.FilterChips
              timeRange={<TracesExplorer.TimeRangeChip presets={['last-24h', 'last-3d']} />}
            />
          </TracesExplorer.FilterBar>
        ),
      });
      await settle(queryClient);

      fireEvent.click(within(getTimeRange()).getByRole('button', { name: 'Last 24 hours', hidden: true }));

      const options = await screen.findAllByRole('menuitemradio', { hidden: true });
      expect(options.map(option => option.textContent)).toEqual(['Last 24 hours', 'Last 3 days']);
    });
  });

  describe('when the host renders its own filter chips', () => {
    it('renders the host chip for each filter', async () => {
      setExplorerHandlers();
      const { queryClient } = renderExplorer({
        initialFilters: { ...DEFAULT_TRACES_FILTERS, tokens: [{ fieldId: 'traceId', value: 'trace-a' }] },
        filterBar: (
          <TracesExplorer.FilterBar>
            <TracesExplorer.FilterChips renderChip={item => <span>host chip for {item.fieldId}</span>} />
          </TracesExplorer.FilterBar>
        ),
      });
      await settle(queryClient);

      expect(screen.getByText('host chip for traceId')).toBeTruthy();
    });
  });
  describe('when the host renders its own filter bar from the explorer hooks', () => {
    it('renders the host field next to the explorer chips', async () => {
      setExplorerHandlers();
      const { queryClient } = renderExplorer({
        initialFilters: { ...DEFAULT_TRACES_FILTERS, tokens: [{ fieldId: 'traceId', value: 'trace-a' }] },
        filterBar: <HostFilterBar />,
      });
      await settle(queryClient);

      expect(getFilterChips().map(chip => chip.textContent)).toEqual([
        expect.stringContaining('Region'),
        expect.stringContaining('trace-a'),
      ]);
    });
  });

  describe('the trace header actions', () => {
    const openTracePanel = async (panelProps?: StudioPanelProps) => {
      setExplorerHandlers();
      const { queryClient } = renderExplorer({
        panelProps,
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather' },
      });
      const dialog = await screen.findByRole('dialog', { name: 'Trace details' });
      await settle(queryClient);
      return dialog;
    };

    it('offers adding the trace to a dataset by default', async () => {
      const dialog = await openTracePanel();

      expect(within(dialog).getByRole('button', { name: 'Add to dataset' })).toBeTruthy();
    });

    it('hides "Add to dataset" when the host renders no dataset dialog', async () => {
      const dialog = await openTracePanel({ withDatasetDialog: false });

      expect(within(dialog).queryByRole('button', { name: 'Add to dataset' })).toBeNull();
      expect(within(dialog).getByRole('button', { name: 'Download trace JSON' })).toBeTruthy();
    });
  });

  describe('when a trace is opened', () => {
    it('does not re-render the filter bar or the columns menu', async () => {
      setExplorerHandlers();
      const onToolbarRender = vi.fn();
      const toolbar = (
        <Profiler id="toolbar" onRender={onToolbarRender}>
          <TracesExplorer.FilterBar />
          <TracesExplorer.ColumnsMenu />
        </Profiler>
      );
      const { queryClient } = renderExplorer({ filterBar: toolbar });
      await settle(queryClient);
      onToolbarRender.mockClear();

      fireEvent.click(traceRow('What is the weather in Paris'));
      await waitFor(() => expect(traceDialog()).toBeTruthy());
      await settle(queryClient);

      expect(onToolbarRender).not.toHaveBeenCalled();
    });
  });

  describe('when a trace is opened while the filters hold an entry the server cannot query', () => {
    it('does not re-render the filter bar or the columns menu', async () => {
      setExplorerHandlers();
      const onToolbarRender = vi.fn();
      const toolbar = (
        <Profiler id="toolbar" onRender={onToolbarRender}>
          <TracesExplorer.FilterBar />
          <TracesExplorer.ColumnsMenu />
        </Profiler>
      );
      const { queryClient } = renderExplorer({
        initialFilters: { ...DEFAULT_TRACES_FILTERS, tokens: [{ fieldId: 'status', value: 'running' }] },
        filterBar: toolbar,
      });
      await settle(queryClient);
      onToolbarRender.mockClear();

      fireEvent.click(traceRow('What is the weather in Paris'));
      await waitFor(() => expect(traceDialog()).toBeTruthy());
      await settle(queryClient);

      expect(onToolbarRender).not.toHaveBeenCalled();
    });
  });

  describe('when the list refetches the same traces', () => {
    it('does not re-render the filter bar or the columns menu', async () => {
      setExplorerHandlers();
      const onToolbarRender = vi.fn();
      const toolbar = (
        <Profiler id="toolbar" onRender={onToolbarRender}>
          <TracesExplorer.FilterBar />
          <TracesExplorer.ColumnsMenu />
        </Profiler>
      );
      const { queryClient } = renderExplorer({ filterBar: toolbar });
      await settle(queryClient);
      const queriesBefore = onTraceQuery.mock.calls.length;
      onToolbarRender.mockClear();

      await queryClient.refetchQueries();
      await settle(queryClient);

      expect(onTraceQuery.mock.calls.length).toBeGreaterThan(queriesBefore);
      expect(onToolbarRender).not.toHaveBeenCalled();
    });
  });

  describe('when a span is opened in the trace panel', () => {
    it('does not re-render the filter bar or the columns menu', async () => {
      setExplorerHandlers();
      const onToolbarRender = vi.fn();
      const onChange = vi.fn<(next: TracesExplorerState) => void>();
      const toolbar = (
        <Profiler id="toolbar" onRender={onToolbarRender}>
          <TracesExplorer.FilterBar />
          <TracesExplorer.ColumnsMenu />
        </Profiler>
      );
      const { queryClient } = renderExplorer({
        filterBar: toolbar,
        onChange,
        initialSelection: { ...EMPTY_TRACES_SELECTION, traceId: 'trace-weather' },
      });
      await settle(queryClient);
      const dialog = await screen.findByRole('dialog', { name: 'Trace details' });
      onToolbarRender.mockClear();

      fireEvent.click(within(dialog).getAllByRole('button', { name: /weather-agent/ })[0]);
      await waitFor(() => expect(onChange.mock.calls.at(-1)?.[0].selection.spanId).toBe('span-weather'));
      await settle(queryClient);

      expect(onToolbarRender).not.toHaveBeenCalled();
    });
  });

  describe('host-selected root sources', () => {
    it('starts a fresh page without showing legacy rows while aggregated roots load', async () => {
      setExplorerHandlers();
      const { rerender, queryClient } = renderExplorer();
      await settle(queryClient);
      expect(screen.getByText('What is the weather in Paris?')).toBeTruthy();
      onTraceQuery.mockClear();

      let release = () => {};
      const pending = new Promise<void>(resolve => {
        release = resolve;
      });
      server.use(
        http.post(`${TEST_BASE_URL}/api/observability/traces/query`, async ({ request }) => {
          onTraceQuery(await request.json());
          await pending;
          return HttpResponse.json(emptyTracesPage);
        }),
      );
      rerender(
        <TestLinkProvider>
          <Harness rootSource="aggregated" />
        </TestLinkProvider>,
      );
      try {
        await waitFor(() => expect(onTraceQuery).toHaveBeenCalled());
        expect(onTraceQuery.mock.calls[0]?.[0]).toMatchObject({ rootSource: 'aggregated', page: { after: null } });
        expect(screen.queryByText('What is the weather in Paris?')).toBeNull();
      } finally {
        release();
      }
      await settle(queryClient);
      onTraceQuery.mockClear();
      rerender(
        <TestLinkProvider>
          <Harness />
        </TestLinkProvider>,
      );
      await settle(queryClient);
      expect(onTraceQuery.mock.calls[0]?.[0]).not.toHaveProperty('rootSource');
      expect(onTraceQuery.mock.calls[0]?.[0]).toMatchObject({ page: { after: null } });
    });

    it('surfaces a refused aggregated request without falling back to light traces', async () => {
      setExplorerHandlers();
      server.use(
        http.post(`${TEST_BASE_URL}/api/observability/traces/query`, async ({ request }) => {
          onTraceQuery(await request.json());
          return HttpResponse.json({ error: 'Aggregated roots unavailable' }, { status: 404 });
        }),
      );
      const { queryClient } = renderExplorer({ rootSource: 'aggregated', features: { traceQuery: false } });
      await settle(queryClient);
      expect(onTraceQuery.mock.calls[0]?.[0]).toMatchObject({ rootSource: 'aggregated' });
      expect(onLightListRequest).not.toHaveBeenCalled();
      expect(screen.queryByText('What is the weather in Paris?')).toBeNull();
      expect(screen.getByText(/Aggregated roots unavailable/)).toBeTruthy();
    });
  });

  describe.each([
    {
      rootSource: undefined,
      server: 'polls deltas',
      capabilities: traceQueryCapabilities,
      tickRequests: onDeltaPoll,
      interval: OBSERVABILITY_LIST_POLL_INTERVAL_MS,
    },
    {
      rootSource: undefined,
      server: 'reloads the list',
      capabilities: noDeltaPollingCapabilities,
      tickRequests: onTraceQuery,
      interval: OBSERVABILITY_LIST_REFETCH_INTERVAL_MS,
    },
    {
      rootSource: 'aggregated' as const,
      server: 'reloads aggregated roots despite advertising delta polling',
      capabilities: traceQueryCapabilities,
      tickRequests: onTraceQuery,
      interval: OBSERVABILITY_LIST_REFETCH_INTERVAL_MS,
    },
  ])(
    'when the auto-refresh tick fires and the explorer $server',
    ({ rootSource, capabilities, tickRequests, interval }) => {
      it('does not re-render the filter bar or the columns menu', async () => {
        setExplorerHandlers(capabilities);
        // Only the poll interval is faked: MSW, React Query and waitFor keep real timeouts.
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        const onToolbarRender = vi.fn();
        const toolbar = (
          <Profiler id="toolbar" onRender={onToolbarRender}>
            <TracesExplorer.FilterBar />
            <TracesExplorer.ColumnsMenu />
          </Profiler>
        );
        try {
          const { queryClient } = renderExplorer({ filterBar: toolbar, rootSource });
          await settle(queryClient);
          const requestsBefore = tickRequests.mock.calls.length;
          onToolbarRender.mockClear();

          act(() => {
            vi.advanceTimersByTime(interval);
          });
          vi.useRealTimers();
          await waitFor(() => expect(tickRequests.mock.calls.length).toBeGreaterThan(requestsBefore));
          await settle(queryClient);

          expect(onToolbarRender).not.toHaveBeenCalled();
          if (rootSource === 'aggregated') {
            expect(onDeltaPoll).not.toHaveBeenCalled();
            expect(
              onTraceQuery.mock.calls.every(
                ([body]) =>
                  typeof body === 'object' && body !== null && 'rootSource' in body && body.rootSource === 'aggregated',
              ),
            ).toBe(true);
          }
        } finally {
          vi.useRealTimers();
        }
      });
    },
  );
});

describe('TracesExplorer.Layout', () => {
  const renderLayout = () =>
    renderWithProviders(
      <TestLinkProvider>
        <StudioTracesExplorer
          selection={EMPTY_TRACES_SELECTION}
          filters={DEFAULT_TRACES_FILTERS}
          onChange={() => {}}
          sort={DEFAULT_TRACES_SORT}
          onSortChange={() => {}}
          metricsSupport={METRICS_SUPPORTED}
          frame={{ breadcrumbs: <span>Traces</span>, tabs: <nav aria-label="Views">Tabs</nav> }}
          toolbar={
            <div role="toolbar" aria-label="Trace filters">
              <StudioFilterBar />
            </div>
          }
        />
      </TestLinkProvider>,
    );

  describe('when the traces have loaded', () => {
    it('pins the tabs above the page body', async () => {
      setExplorerHandlers();

      renderLayout();

      expect(await screen.findByText('What is the weather in Paris?')).toBeTruthy();
      const tabs = screen.getByRole('navigation', { name: 'Views' });
      expect(tabs.closest('main')).toBeNull();
      expect(tabs.closest('header')).toBeNull();
    });

    it('puts the toolbar in the page body, above the list', async () => {
      setExplorerHandlers();

      renderLayout();

      expect(await screen.findByText('What is the weather in Paris?')).toBeTruthy();
      const toolbar = screen.getByRole('toolbar', { name: 'Trace filters' });
      const main = screen.getByRole('main');
      expect(main.contains(toolbar)).toBe(true);
      const row = screen.getByText('What is the weather in Paris?');
      expect(toolbar.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });

  describe('when the filter fields are still being discovered', () => {
    it('keeps the tabs and holds the toolbar behind the skeleton', async () => {
      setExplorerHandlers();
      server.use(
        http.post(`${TEST_BASE_URL}/api/observability/traces/query/fields`, async () => {
          await delay('infinite');
          return HttpResponse.json(emptyTraceQueryFields);
        }),
      );

      renderLayout();

      expect(await screen.findByRole('navigation', { name: 'Views' })).toBeTruthy();
      expect(screen.getByTestId('traces-page-skeleton')).toBeTruthy();
      expect(screen.queryByRole('toolbar', { name: 'Trace filters' })).toBeNull();
    });
  });

  describe('when the list request fails', () => {
    it('keeps the toolbar so the filters can still be changed', async () => {
      setExplorerHandlers();
      server.use(
        http.post(`${TEST_BASE_URL}/api/observability/traces/query`, () =>
          HttpResponse.json({ error: 'Bad filter' }, { status: 422 }),
        ),
      );

      renderLayout();

      expect(await screen.findByText('Failed to load traces')).toBeTruthy();
      expect(screen.getByRole('toolbar', { name: 'Trace filters' })).toBeTruthy();
    });
  });

  describe('saved views', () => {
    it('applies a view to the URL and the explorer columns', async () => {
      localStorage.clear();
      setExplorerHandlers();
      const byHand = new URLSearchParams();
      applyTracePropertyFilterTokens(byHand, [{ fieldId: 'status', value: 'error' }]);
      byHand.set(TRACE_DATE_PRESET_PARAM, 'last-24h');
      const state = savedViewFromSearchParams('traces', byHand, {
        columns: { visibleColumns: ['type', 'output', 'duration'], customColumns: [], metadataKeys: [] },
      });
      const source = createInMemorySavedViewsSource([{ name: 'Errors', state }]);
      renderWithProviders(
        <SavedViewsProvider source={source} queryKeyScope={['test']}>
          <TestLinkProvider>
            <SearchParamsHost initial="">
              {urlState => <Harness tabs={<StudioSavedViews {...urlState} />} />}
            </SearchParamsHost>
          </TestLinkProvider>
        </SavedViewsProvider>,
      );
      await screen.findByText('What is the weather in Paris?');

      fireEvent.click(await screen.findByLabelText(/^View: /));
      fireEvent.click(await screen.findByRole('option', { name: 'Errors' }));

      await waitFor(() => expect(screen.getByTestId('search-params').textContent).toBe(byHand.toString()));
      fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
      expect((await screen.findByRole('menuitemcheckbox', { name: 'Input' })).getAttribute('aria-checked')).toBe(
        'false',
      );
      expect(screen.getByRole('menuitemcheckbox', { name: 'Output' }).getAttribute('aria-checked')).toBe('true');
    });

    it('shows no saved views when the host does not store them', async () => {
      setExplorerHandlers();
      renderWithProviders(
        <TestLinkProvider>
          <SearchParamsHost initial="">
            {urlState => <Harness tabs={<StudioSavedViews {...urlState} />} />}
          </SearchParamsHost>
        </TestLinkProvider>,
      );
      await screen.findByText('What is the weather in Paris?');

      expect(screen.queryByLabelText(/^View: /)).toBeNull();
    });
  });
});
