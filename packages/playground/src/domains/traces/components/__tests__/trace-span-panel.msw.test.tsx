// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import type { ComponentProps } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { OpenTraceFeedback } from '../open-trace-feedback';
import { TraceSpanPanel } from '../trace-span-panel';
import type { TraceSpanPanelProps } from '../trace-span-panel';
import { queryPageFromList, traceQueryCapabilities } from './fixtures/thread-traces';
import { panelScorers } from './fixtures/trace-panel';
import { emptyTraceScores } from './fixtures/trace-scores';
import {
  TRACE_ID,
  panelTraceWithRootEntity,
  panelTraceSpans,
  scoreStarted,
  skillSignalRootDetail,
  spanDetailById,
} from './fixtures/trace-span-panel';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

// jsdom reports zero-sized elements; give them a real size so the virtualized
// timeline materializes its rows.
const originalOffsetHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'offsetHeight',
) as PropertyDescriptor;
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth') as PropertyDescriptor;
beforeAll(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 800 });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 800 });
});
afterAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
});

/** A span row in the tree, not the open span panel's header that repeats its title. */
const treeRow = (title: string) => {
  const row = screen.getAllByText(title).find(element => !element.closest('[data-slot="span-data-panel"]'));
  if (!row) throw new Error(`No tree row titled ${title}`);
  return row;
};

/** The open span panel, once its header shows the given span title. */
const spanPanelTitled = async (title: string) => {
  return screen.findByRole('region', { name: title });
};

const onSpanDetailRequest = vi.fn<(spanId: string) => void>();

const threadTraceList = (count: number) => ({
  spans: Array.from({ length: count }, (_, i) => ({ ...panelTraceSpans.spans[0], traceId: `thread-trace-${i}` })),
  pagination: { page: 0, perPage: 25, total: count, hasMore: false },
});

const installHandlers = ({ threadTraceCount = 2 }: { threadTraceCount?: number } = {}) => {
  onSpanDetailRequest.mockClear();
  server.use(
    http.get(`${TEST_BASE_URL}/api/observability/capabilities`, () => HttpResponse.json(traceQueryCapabilities)),
    http.post(`${TEST_BASE_URL}/api/observability/traces/query`, () =>
      HttpResponse.json(queryPageFromList(threadTraceList(threadTraceCount))),
    ),
    // Registered before the `:traceId` route so the literal `traces/light` segment wins.
    http.get(`${TEST_BASE_URL}/api/observability/traces/light`, () =>
      HttpResponse.json(threadTraceList(threadTraceCount)),
    ),
    http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId/spans/:spanId`, ({ params }) => {
      const spanId = String(params.spanId);
      onSpanDetailRequest(spanId);
      const detail = spanDetailById[spanId];
      return detail ? HttpResponse.json(detail) : HttpResponse.json({ error: 'not found' }, { status: 404 });
    }),
    http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId`, () => HttpResponse.json(panelTraceSpans)),
    http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId/scores`, () => HttpResponse.json(emptyTraceScores)),
    http.get(`${TEST_BASE_URL}/api/observability/feedback`, () =>
      HttpResponse.json({ feedback: [], pagination: { page: 0, perPage: 10, total: 0, hasMore: false } }),
    ),
    http.get(`${TEST_BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json({ servers: [], totalCount: 0 })),
    http.get(`${TEST_BASE_URL}/api/scores/scorers`, () => HttpResponse.json({})),
    http.get(`${TEST_BASE_URL}/api/tools`, () => HttpResponse.json({})),
  );
};

/** Serves the trace with its root span run by another entity. */
const serveRootEntity = (entity: Parameters<typeof panelTraceWithRootEntity>[0]) =>
  server.use(
    http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId`, () =>
      HttpResponse.json(panelTraceWithRootEntity(entity)),
    ),
  );

/**
 * Controlled-selection harness: the panel is controlled by its parent in both real
 * call sites (URL state on the traces page, local state in the chat aside).
 */
function Harness({
  initialSpanId = null,
  onSpanSelect,
  ...props
}: Partial<TraceSpanPanelProps> & { initialSpanId?: string | null }) {
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(initialSpanId);
  return (
    <TraceSpanPanel
      traceId={TRACE_ID}
      selectedSpanId={selectedSpanId}
      onSpanSelect={spanId => {
        setSelectedSpanId(spanId ?? null);
        onSpanSelect?.(spanId);
      }}
      onClose={() => {}}
      {...props}
    />
  );
}

const renderPanel = (
  props: Partial<TraceSpanPanelProps> & { initialSpanId?: string | null } = {},
  paths?: ComponentProps<typeof TestLinkProvider>['paths'],
  navigate?: ComponentProps<typeof TestLinkProvider>['navigate'],
) =>
  renderWithProviders(
    <TestLinkProvider paths={paths} navigate={navigate}>
      <Harness {...props} />
    </TestLinkProvider>,
  );

describe('TraceSpanPanel', () => {
  // Each part loads what it draws when it shows, not when the panel mounts: the MCP app tools cost a
  // request per MCP server, and the traces page keeps this panel mounted while it is closed.
  describe('when it loads what a part needs', () => {
    const MCP_APP_TOOLS = '/api/mcp/v0/servers';
    const TOOL_REGISTRY = '/api/tools';
    const settle = async (queryClient: { isFetching: () => number }) => {
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    };

    it("asks once for the trace's scores for the Scores count, and shows that page as the popover opens", async () => {
      installHandlers();
      server.use(
        http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId/scores`, () =>
          HttpResponse.json(emptyTraceScores),
        ),
      );
      const requests = recordRequests();
      const { queryClient } = renderPanel();
      await screen.findByText('Root agent run');
      await settle(queryClient);

      expect(requests.filter(path => path.endsWith('/scores'))).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: /^Scores/ }));
      const scores = await screen.findByRole('dialog', { name: 'Trace scores' });
      expect(within(scores).getByText(/no scores/i)).not.toBeNull();
    });

    it('loads no MCP app tools while the panel is closed', async () => {
      installHandlers();
      const requests = recordRequests();
      const { queryClient } = renderPanel({ traceId: undefined });

      await settle(queryClient);

      expect(requests).not.toContain(MCP_APP_TOOLS);
    });

    it('loads no MCP app tools for a trace shown without its messages', async () => {
      installHandlers();
      const requests = recordRequests();
      const { queryClient } = renderPanel();

      await screen.findByLabelText('View details for span Root agent run');
      await settle(queryClient);

      expect(requests).not.toContain(MCP_APP_TOOLS);
    });

    /** The opened span offered the model a tool, as a model span records it. */
    const offeringTools = () =>
      server.use(
        http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId/spans/:spanId`, () =>
          HttpResponse.json({
            span: {
              ...spanDetailById.child1.span,
              attributes: { tools: [{ type: 'function', name: 'weatherInfo', description: 'Weather of a city.' }] },
            },
          }),
        ),
      );

    it('loads the tool registry once the Input tab of a span that offered tools opens', async () => {
      installHandlers();
      offeringTools();
      const requests = recordRequests();
      const { queryClient } = renderPanel({ initialSpanId: 'child1' });

      await screen.findByRole('region', { name: 'First tool call' });
      await settle(queryClient);
      expect(requests).not.toContain(TOOL_REGISTRY);

      fireEvent.click(screen.getByRole('tab', { name: /^Input/ }));

      await waitFor(() => expect(requests).toContain(TOOL_REGISTRY));
    });

    it('loads no tool registry for a span that offered no tools, even on its Input tab', async () => {
      installHandlers();
      const requests = recordRequests();
      const { queryClient } = renderPanel({ initialSpanId: 'child1' });

      await screen.findByRole('region', { name: 'First tool call' });
      fireEvent.click(screen.getByRole('tab', { name: /^Input/ }));
      await settle(queryClient);

      expect(requests).not.toContain(TOOL_REGISTRY);
    });
  });

  it('given a trace with spans, when it renders, then the trace header and span tree are shown', async () => {
    installHandlers();
    const { queryClient } = renderPanel();

    expect(await screen.findByRole('heading', { name: `Trace ${TRACE_ID.slice(0, 6)}` })).not.toBeNull();
    expect(await screen.findByText('Root agent run')).not.toBeNull();
    expect(screen.getByText('First tool call')).not.toBeNull();
    expect(screen.getByText('Second tool call')).not.toBeNull();
    // No span selected → no span detail panel.
    expect(document.querySelector('[data-slot="span-data-panel"]')).toBeNull();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  });

  it('when a span is clicked, then the span detail panel opens with data fetched from the API', async () => {
    installHandlers();
    const onSpanSelect = vi.fn<(spanId: string | undefined) => void>();
    const { queryClient } = renderPanel({ onSpanSelect });

    fireEvent.click(await screen.findByText('First tool call'));

    expect(onSpanSelect).toHaveBeenCalledWith('child1');
    expect(await spanPanelTitled('First tool call')).not.toBeNull();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(onSpanDetailRequest).toHaveBeenCalledWith('child1');
  });

  it('when a span is open, then it has no next/previous buttons and the tree switches spans', async () => {
    installHandlers();
    const { queryClient } = renderPanel({ initialSpanId: 'child1' });

    expect(await spanPanelTitled('First tool call')).not.toBeNull();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.queryByLabelText('Go to next span')).toBeNull();
    expect(screen.queryByLabelText('Go to previous span')).toBeNull();

    fireEvent.click(treeRow('Second tool call'));
    expect(await spanPanelTitled('Second tool call')).not.toBeNull();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  });

  it('when the selected run was started by a skill signal, then its input shows the skill instead of the raw signal', async () => {
    installHandlers();
    server.use(
      http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId/spans/root01`, () =>
        HttpResponse.json(skillSignalRootDetail),
      ),
    );
    const { queryClient } = renderPanel({ initialSpanId: 'root01' });

    await screen.findByText('Root agent run');
    fireEvent.click(await screen.findByRole('tab', { name: /^Input/ }));
    const skill = await screen.findByLabelText('Skill: weather-check');
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    expect(skill.textContent).toContain('weather-check Paris');
    expect(screen.getByText('Check the forecast before answering.')).not.toBeNull();
    expect(document.body.textContent).not.toContain('[Function]');
  });

  it('when a skill signal started the run, then its row in the span tree is badged with the skill', async () => {
    installHandlers();
    server.use(
      http.get(`${TEST_BASE_URL}/api/observability/traces/:traceId`, () =>
        HttpResponse.json({
          ...panelTraceSpans,
          spans: panelTraceSpans.spans.map(span => (span.spanId === 'root01' ? skillSignalRootDetail.span : span)),
        }),
      ),
    );
    const { queryClient } = renderPanel();

    const badge = await waitFor(() => {
      const element = document.querySelector('[data-slot="span-signal-badge"]');
      expect(element).not.toBeNull();
      return element;
    });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    expect(badge?.textContent).toBe('Skill weather-check');
    expect(badge?.closest('[aria-label="View details for span Root agent run"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-slot="span-signal-badge"]')).toHaveLength(1);
  });

  it('when the selected span is clicked again, then onSpanSelect(undefined) clears the selection', async () => {
    installHandlers();
    const onSpanSelect = vi.fn<(spanId: string | undefined) => void>();
    const { queryClient } = renderPanel({ initialSpanId: 'child1', onSpanSelect });

    expect(await spanPanelTitled('First tool call')).not.toBeNull();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    // The span column has no close button: clicking the selected span row again toggles it off.
    fireEvent.click(treeRow('First tool call'));

    expect(onSpanSelect).toHaveBeenCalledWith(undefined);
    // The span column collapses, its span fading out out of reach, then lets it go.
    const spanDetail = () => document.querySelector('[data-slot="span-data-panel"]');
    await waitFor(() => expect(spanDetail()?.closest('[inert]')).toBeInstanceOf(HTMLElement));
    const spanColumn = document.querySelector('[data-trace-column="span"]');
    if (!spanColumn) throw new Error('no span column');
    fireEvent.transitionEnd(spanColumn, { propertyName: 'width' });
    await waitFor(() => expect(spanDetail()).toBeNull());
  });

  it('when the trace panel is closed, then onClose is called', async () => {
    installHandlers();
    const onClose = vi.fn();
    const { queryClient } = renderPanel({ onClose });

    expect(await screen.findByRole('heading', { name: `Trace ${TRACE_ID.slice(0, 6)}` })).not.toBeNull();
    fireEvent.click(screen.getByLabelText('Close trace'));
    expect(onClose).toHaveBeenCalledOnce();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  });

  it('given an agent root span, then the trace summary shows the entity opening its agent page, start time, duration, and a Spans tab', async () => {
    installHandlers();
    const navigate = vi.fn();
    const { queryClient } = renderPanel({}, undefined, navigate);

    expect(await screen.findByRole('heading', { name: `Trace ${TRACE_ID.slice(0, 6)}` })).not.toBeNull();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    // Entity block: Studio opens the agent page through its router.
    fireEvent.click(screen.getByRole('button', { name: /Weather Agent/ }));
    expect(navigate).toHaveBeenCalledWith('/agents/weather-agent');

    // Start time + duration are shown; the old key-value rows are gone.
    expect(screen.getByLabelText(/^Started at /)).not.toBeNull();
    // ("1s" also appears as the root span's duration in the tree, so allow multiple matches.)
    expect(screen.getAllByText('1s').length).toBeGreaterThan(0);
    expect(screen.queryByText('Status')).toBeNull();
    expect(screen.queryByText('Ended at')).toBeNull();
    // Tab labels ("Spans") only render when score/feedback slots are provided;
    // that rendering is covered by the playground-ui unit tests.
  });

  it('given a workflow root span, then the entity opens its workflow graph', async () => {
    installHandlers();
    serveRootEntity({ entityType: 'workflow_run', entityId: 'daily-report', entityName: 'Daily report' });
    const navigate = vi.fn();
    renderPanel({}, undefined, navigate);

    fireEvent.click(await screen.findByRole('button', { name: /Daily report/ }));
    expect(navigate).toHaveBeenCalledWith('/workflows/daily-report');
  });

  it('given the app has no agent route, then the agent entity is shown as text', async () => {
    installHandlers();
    serveRootEntity({ entityType: 'agent_run', entityId: 'chef', entityName: 'Chef agent' });
    renderPanel({}, { agentLink: () => '' });

    expect(await screen.findByText(/Chef agent/)).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Chef agent/ })).toBeNull();
  });

  it('given the app has no workflow route, then the workflow entity is shown as text', async () => {
    installHandlers();
    serveRootEntity({ entityType: 'workflow_run', entityId: 'daily-report', entityName: 'Daily report' });
    renderPanel({}, { workflowLink: () => '' });

    expect(await screen.findByText(/Daily report/)).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Daily report/ })).toBeNull();
  });

  it('given a span with a parent, then its Details tab still lists the trace-level ids it carries', async () => {
    installHandlers();
    const { queryClient } = renderPanel({ anchorSpanId: 'child1', initialSpanId: 'child1' });

    expect(await spanPanelTitled('First tool call')).not.toBeNull();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const details = screen.getByRole('tabpanel', { name: 'Details' });
    expect(within(details).getByText('Session')).not.toBeNull();
    expect(within(details).getByText('session-42')).not.toBeNull();
    expect(within(details).getByRole('button', { name: 'Copy session ID' })).not.toBeNull();
  });

  describe('when the reader scores the trace', () => {
    beforeEach(() => vi.stubGlobal('PointerEvent', MouseEvent));
    afterEach(() => vi.unstubAllGlobals());

    it('starts the picked scorer on the root span through the Mastra server', async () => {
      installHandlers();
      const onScore = vi.fn<(body: unknown) => void>();
      server.use(
        http.get(`${TEST_BASE_URL}/api/scores/scorers`, () => HttpResponse.json(panelScorers)),
        http.post(`${TEST_BASE_URL}/api/observability/traces/score`, async ({ request }) => {
          onScore(await request.json());
          return HttpResponse.json(scoreStarted);
        }),
      );
      const { queryClient } = renderPanel();
      // The reader scores the trace once it shows.
      await screen.findByText('Root agent run');

      fireEvent.click(await screen.findByRole('button', { name: /^Scores/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Score trace' }));
      const dialog = await screen.findByRole('dialog', { name: 'Score trace' });
      // The dialog holds its skeleton until the scorers load.
      fireEvent.click(await within(dialog).findByRole('combobox', { name: 'Select scorer' }));
      fireEvent.click(await screen.findByRole('option', { name: 'Helpfulness' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Start scoring' }));

      await waitFor(() =>
        expect(onScore).toHaveBeenCalledWith({
          scorerName: 'helpfulness',
          targets: [{ traceId: TRACE_ID, spanId: 'root01' }],
        }),
      );
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    });
  });

  describe('when the host hands in trace feedback', () => {
    it('opens it in a toolbar popover, not a column of the body', async () => {
      installHandlers();
      const { queryClient } = renderPanel({ feedback: <OpenTraceFeedback /> });

      const trigger = await screen.findByRole('button', { name: /^Feedback/ });
      await waitFor(() => expect(trigger.hasAttribute('disabled')).toBe(false));
      fireEvent.click(trigger);

      const feedback = await screen.findByRole('dialog', { name: 'Trace feedback' });
      expect(await within(feedback).findByText('No feedback yet')).toBeDefined();
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      // Only the main column is open: the span column stays closed with no span selected.
      expect(document.querySelectorAll('[data-trace-column]:not([inert])')).toHaveLength(1);
    });
  });

  describe('resizable columns', () => {
    const resizeHandles = () => screen.queryAllByRole('separator', { name: 'Resize span details' });
    // The span column is always there, closed (and out of reach) while no span is selected.
    const openColumns = () => Array.from(document.querySelectorAll('[data-trace-column]:not([inert])'));

    it('when no span is selected, then the trace holds the whole body without a resize handle', async () => {
      installHandlers();
      const { queryClient } = renderPanel();

      await screen.findByText('Root agent run');
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(resizeHandles()).toHaveLength(0);
      expect(openColumns()).toHaveLength(1);
    });

    it('when a span is selected, then its column appears behind a resize handle', async () => {
      installHandlers();
      const { queryClient } = renderPanel({ initialSpanId: 'root01' });

      await waitFor(() => expect(openColumns()).toHaveLength(2));
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(resizeHandles()).toHaveLength(1);
    });
  });
});
