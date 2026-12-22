// @vitest-environment jsdom
import { MastraClient } from '@mastra/client-js';
import type { DashboardWidget, DashboardWidgetView } from '@mastra/client-js';
import { requestKey, sendRequest } from '@mastra/react/hooks/dashboards';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { olderServerCapabilities } from '../../metrics/components/__tests__/fixtures/trace-aggregate';
import { renderInMetrics, seedMetrics, serveCapabilities } from '../../metrics/components/__tests__/metrics-msw';
import type { MetricsScope } from '../../metrics/hooks/use-metrics';
import { DashboardGridCell } from '../components/dashboard-grid';
import { DashboardRenderer } from '../components/dashboard-renderer';
import { StatelessWidget } from '../components/stateless-widget';
import { BUILT_IN_WIDGET_KINDS } from '../kinds';
import type { OnDashboardDrilldown, OnDashboardRangeSelect } from '../lib/definition';
import type { DashboardEnvironment } from '../lib/gate';
import { planWidget } from '../lib/plan-widget';
import type { ReadyPreparedWidget } from '../lib/plan-widget';
import { prepareWidget } from '../lib/prepare-widget';
import type { DashboardRequest, DashboardResult } from '../lib/requests';
import type { DashboardExpand, WidgetState } from '../widget-kind';
import {
  find,
  metricsWidget,
  normalise,
  pickIn,
  recordRequests,
  SCOPES,
  serveBreakdown,
  settle,
  TEST_NOW,
} from './equality-harness';
import type { Rendered } from './equality-harness';
import { DashboardHostWidget } from './fixtures/dashboard-host-widget';
import { kpisWidget, scoresWidget } from './fixtures/metrics-widgets';
import { useAggregateDashboardEnvironment } from './fixtures/use-aggregate-dashboard-environment';
import { MetricsCard, onCardHover } from '@/ds/components/MetricsCard';
import { useFixedChartSize } from '@/test/chart-size';
import { server } from '@/test/msw-server';
import { TEST_BASE_URL } from '@/test/render';

/**
 * `StatelessWidget` is what a host without React Query or a Mastra client context renders, such as
 * an MCP App. These tests play that host: they take the page's environment as plain data, plan each
 * widget with `planWidget`, send the requests with `sendRequest`, and render the answers. What it
 * shows and asks for must match `DashboardRenderer` exactly.
 */

const registry = new Map(BUILT_IN_WIDGET_KINDS.map(k => [k.kind, k]));
const CAPABILITIES = 'GET /api/observability/capabilities';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function prepared(widget: DashboardWidget, scope: MetricsScope | undefined): ReadyPreparedWidget {
  const result = prepareWidget(widget, registry, scope ? 'org' : 'project');
  if (result.ok !== true) throw new Error(`${widget.id} doesn't prepare`);
  return result;
}

/** The environment the renderer builds, sent through JSON as a host would receive it. */
async function capturedEnv(scope: MetricsScope | undefined): Promise<DashboardEnvironment> {
  const seen: { env?: DashboardEnvironment } = {};
  function Probe() {
    seen.env = useAggregateDashboardEnvironment();
    return null;
  }
  const recorder = recordRequests();
  const { unmount } = renderInMetrics(<Probe />, { scope });
  await settle(recorder);
  recorder.stop();
  unmount();
  const env = seen.env;
  if (!env) throw new Error('the environment never settled');
  expect(env.gates.trace.status).not.toBe('loading');
  const { projectLabel: _, ...data } = env;
  // Dates cross as ISO strings; the host revives them.
  const revived = JSON.parse(JSON.stringify(data), (_key, value) =>
    typeof value === 'string' && ISO_DATE.test(value) ? new Date(value) : value,
  );
  return { ...revived, projectLabel: scope?.projectLabel };
}

const keyOf = (request: DashboardRequest) => JSON.stringify(requestKey(request));

/**
 * A host with no React Query: it holds the widget's state, plans its requests, sends each new one
 * once through its own client, and passes the answers back in order.
 */
function Host({ widget, env }: { widget: ReadyPreparedWidget; env: DashboardEnvironment }) {
  const client = useRef(new MastraClient({ baseUrl: TEST_BASE_URL })).current;
  const asked = useRef(new Set<string>());
  const [state, setState] = useState<WidgetState>({});
  const [answers, setAnswers] = useState<Record<string, DashboardResult>>({});
  const [attempt, setAttempt] = useState(0);
  const answersTo = (requests: (DashboardRequest | undefined)[]) =>
    requests.map(r => (r ? answers[keyOf(r)] : undefined));

  const first = planWidget(widget, env, state);
  const discover = first.status === 'ready' ? first.discover : [];
  const discovered = answersTo(discover);
  const plan = planWidget(widget, env, state, discovered);
  const requests = plan.status === 'ready' ? plan.requests : [];
  const wanted = [...discover, ...requests].filter(r => r !== undefined);
  const wantedKey = JSON.stringify(wanted.map(keyOf));

  useEffect(() => {
    for (const request of wanted) {
      const key = keyOf(request);
      if (asked.current.has(key)) continue;
      asked.current.add(key);
      const settled = (result: DashboardResult) => setAnswers(all => ({ ...all, [key]: result }));
      setAnswers(all => ({
        ...all,
        [key]: { data: all[key]?.data, isLoading: !all[key], isRefetching: !!all[key], isError: false },
      }));
      sendRequest(client, request).then(
        data => settled({ data, isLoading: false, isRefetching: false, isError: false }),
        error => settled({ isLoading: false, isRefetching: false, isError: true, error }),
      );
    }
    // `wanted` is new every render; its keys say when it changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantedKey, attempt]);

  return (
    <DashboardGridCell id={widget.widget.id} span={12}>
      <StatelessWidget
        prepared={widget}
        env={env}
        state={state}
        onStateChange={setState}
        discovered={discovered}
        results={answersTo(requests)}
        onRetry={() => {
          for (const [key, result] of Object.entries(answers)) if (result.isError) asked.current.delete(key);
          setAttempt(a => a + 1);
        }}
        scope="project"
      />
    </DashboardGridCell>
  );
}

async function renderRenderer(widget: DashboardWidget, scope: MetricsScope | undefined): Promise<Rendered> {
  const recorder = recordRequests();
  const { container } = renderInMetrics(
    <DashboardRenderer
      renderWidget={widget => <DashboardHostWidget {...widget} />}
      definition={{ schemaVersion: 1, rows: [{ widgets: [widget] }] }}
      scope={scope ? 'org' : 'project'}
    />,
    { scope },
  );
  await settle(recorder);
  recorder.stop();
  return {
    root: find(container, `[data-widget-id="${widget.id}"]`),
    sent: recorder.sent.filter(r => r !== CAPABILITIES),
  };
}

async function renderHost(widget: DashboardWidget, scope: MetricsScope | undefined): Promise<Rendered> {
  const env = await capturedEnv(scope);
  const recorder = recordRequests();
  // No `MastraReactProvider`, no `QueryClientProvider`: the host's own client sends everything.
  const { container } = render(<Host widget={prepared(widget, scope)} env={env} />);
  await settle(recorder);
  recorder.stop();
  return { root: find(container, `[data-widget-id="${widget.id}"]`), sent: recorder.sent };
}

function expectSame(renderer: Rendered, host: Rendered) {
  expect(host.sent.toSorted()).toEqual(renderer.sent.toSorted());
  expect(normalise(host.root.innerHTML)).toBe(normalise(renderer.root.innerHTML));
}

async function pick(side: Rendered, view: string) {
  const recorder = recordRequests();
  pickIn(side.root, view);
  await settle(recorder);
  recorder.stop();
  return recorder.sent.filter(r => r !== CAPABILITIES);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(TEST_NOW));
  seedMetrics();
  serveBreakdown();
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(Object.entries(SCOPES))('a host rendering StatelessWidget at %s scope', (_name, scope) => {
  it.each([
    ['kpis', kpisWidget],
    ['timeseries', metricsWidget('agent-runs')],
    ['timeseries with percentiles', metricsWidget('latency')],
    ['scores', scoresWidget],
    ['table', metricsWidget('breakdown')],
  ])('sends what DashboardRenderer sends and shows what it shows for %s', async (_kind, widget) => {
    const renderer = await renderRenderer(widget, scope);
    const host = await renderHost(widget, scope);
    expect(host.sent.length).toBeGreaterThan(0);
    expectSame(renderer, host);
  });

  it.each([
    ['agent-runs', 'Failure rate'],
    ['latency', 'Workflow latency'],
    ['breakdown', 'Breakdown by model'],
  ])('switches %s to %s as the renderer does', async (id, view) => {
    const widget = metricsWidget(id);
    const renderer = await renderRenderer(widget, scope);
    renderer.sent = await pick(renderer, view);
    const host = await renderHost(widget, scope);
    host.sent = await pick(host, view);
    expectSame(renderer, host);
  });
});

describe('StatelessWidget on its own', () => {
  const env: DashboardEnvironment = {
    window: { start: new Date('2026-10-27T12:00:00Z'), end: new Date(TEST_NOW) },
    filters: { timestamp: { start: new Date('2026-10-27T12:00:00Z'), end: new Date(TEST_NOW) } },
    comparisonLabel: 'vs previous 24h',
    gates: { trace: { status: 'ready' }, span: { status: 'ready' } },
  };

  /** Every request the widget could send fails the test, so rendering it proves it sends none. */
  function recordNothing() {
    const sent: string[] = [];
    server.events.on('request:start', ({ request }) => void sent.push(`${request.method} ${request.url}`));
    return sent;
  }

  const results = (count: number, result: DashboardResult) => Array.from({ length: count }, () => result);
  const loaded = (): DashboardResult => ({ isLoading: false, isRefetching: false, isError: false });

  it('sends nothing and holds no state: a view pick only reports the next state', async () => {
    const sent = recordNothing();
    const onStateChange = vi.fn();
    const widget = prepared(metricsWidget('agent-runs'), undefined);
    const plan = planWidget(widget, env, {});
    if (plan.status !== 'ready') throw new Error('not ready');
    const { container } = render(
      <StatelessWidget
        prepared={widget}
        env={env}
        state={{}}
        onStateChange={onStateChange}
        results={results(plan.requests.length, { isLoading: true, isRefetching: false, isError: false })}
        onRetry={() => {}}
        scope="project"
      />,
    );
    const before = container.innerHTML;
    pickIn(container, 'Failure rate');
    await act(() => new Promise(r => setTimeout(r, 20)));

    expect(onStateChange).toHaveBeenCalledWith({ view: 1 });
    // Nothing changed: the host decides whether the pick takes.
    expect(container.innerHTML).toBe(before);
    expect(sent).toEqual([]);
  });

  it('plans the picked view once the host passes the new state', () => {
    const widget = prepared(metricsWidget('latency'), undefined);
    const open = planWidget(widget, env, {});
    const picked = planWidget(widget, env, { view: 1 });
    if (open.status !== 'ready' || picked.status !== 'ready') throw new Error('not ready');
    expect(picked.requests.length).toBeGreaterThan(0);
    expect(picked.requests).not.toEqual(open.requests);
  });

  it('plans the scorers it discovers before asking for their scores', () => {
    const widget = prepared(scoresWidget, undefined);
    const first = planWidget(widget, env, {});
    if (first.status !== 'ready') throw new Error('not ready');
    expect(first.discover.map(r => r?.method)).toEqual(['listScores']);
    expect(first.requests).toEqual([]);

    const discovered: DashboardResult[] = [
      {
        ...loaded(),
        data: {
          method: 'listScores',
          data: {
            scores: [
              { scorerId: 'b', scorerName: 'B' },
              { scorerId: 'a', scorerName: 'A' },
            ] as never,
            pagination: { total: 2, page: 0, perPage: 100, hasMore: false },
          },
        },
      },
    ];
    const plan = planWidget(widget, env, {}, discovered);
    if (plan.status !== 'ready') throw new Error('not ready');
    // A mean and a series per scorer: means first, then series.
    expect(plan.requests).toHaveLength(4);
    const scorerOf = (r: DashboardRequest | undefined) => (r?.args as { scorerId?: string }).scorerId;
    expect(plan.requests.map(scorerOf)).toEqual(['a', 'b', 'a', 'b']);
  });

  it('shows a loading card while the aggregates it needs wait on capabilities', () => {
    const waiting = {
      ...env,
      gates: { trace: { status: 'loading' }, span: { status: 'loading' } },
    } as DashboardEnvironment;
    const widget = prepared(metricsWidget('breakdown'), undefined);
    expect(planWidget(widget, waiting, {}).status).toBe('pending');
    const { container } = render(
      <StatelessWidget
        prepared={widget}
        env={waiting}
        state={{}}
        onStateChange={() => {}}
        onRetry={() => {}}
        scope="project"
      />,
    );
    expect(within(container).getByText('Breakdown')).toBeDefined();
    expect(container.querySelector('[data-variant="pulse"]')).not.toBeNull();
  });

  it('renders nothing when the server has no aggregates for it', () => {
    const none = {
      ...env,
      gates: { trace: { status: 'unavailable' }, span: { status: 'unavailable' } },
    } as DashboardEnvironment;
    const widget = prepared(metricsWidget('breakdown'), undefined);
    expect(planWidget(widget, none, {}).status).toBe('hidden');
    const { container } = render(
      <StatelessWidget
        prepared={widget}
        env={none}
        state={{}}
        onStateChange={() => {}}
        onRetry={() => {}}
        scope="project"
      />,
    );
    expect(container.innerHTML).toBe('');
  });

  // Every kind keeps the host's slot, whichever view is open, e.g. so a pinned widget can always be unpinned.
  it.each([
    ['a bar chart', metricsWidget('agent-runs'), {}],
    ['a line chart', metricsWidget('agent-runs'), { view: 1 }],
    ['a scores chart', scoresWidget, {}],
    ['a table', metricsWidget('breakdown'), {}],
    ['the KPI group', kpisWidget, {}],
  ])("shows the host's actions on %s", (_, definition, state: WidgetState) => {
    const widget = prepared(definition, undefined);
    const plan = planWidget(widget, env, state);
    if (plan.status !== 'ready') throw new Error('not ready');
    render(
      <StatelessWidget
        prepared={widget}
        env={env}
        state={state}
        onStateChange={() => {}}
        results={results(plan.requests.length, { isLoading: true, isRefetching: false, isError: false })}
        onRetry={() => {}}
        scope="project"
        actions={
          <MetricsCard.Action label="Share it" className={onCardHover}>
            <span />
          </MetricsCard.Action>
        }
      />,
    );

    expect(screen.getByRole('button', { name: 'Share it' })).toBeDefined();
  });

  describe('when the aggregates a widget needs wait on capabilities', () => {
    const waiting: DashboardEnvironment = {
      ...env,
      gates: { trace: { status: 'loading' }, span: { status: 'loading' } },
    };

    it.each([
      ['a chart', metricsWidget('distinct-ids')],
      ['a table', metricsWidget('breakdown')],
    ])("keeps the host's actions on %s's loading card", (_, definition) => {
      const widget = prepared(definition, undefined);
      expect(planWidget(widget, waiting, {}).status).toBe('pending');
      render(
        <StatelessWidget
          prepared={widget}
          env={waiting}
          state={{}}
          onStateChange={() => {}}
          onRetry={() => {}}
          scope="project"
          actions={
            <MetricsCard.Action label="Share it" className={onCardHover}>
              <span />
            </MetricsCard.Action>
          }
        />,
      );

      expect(screen.getByRole('button', { name: 'Share it' })).toBeDefined();
    });
  });

  describe("a table's column actions", () => {
    /** Breakdown by agent at org scope: a name, a project (dimension), figures (values) and % Change. */
    function renderAgents(columnActions?: (columnId: string) => ReactNode) {
      const widget = prepared(metricsWidget('breakdown'), SCOPES.org);
      const view = widget.views.findIndex(v => v.label === 'Breakdown by agent');
      const plan = planWidget(widget, env, { view });
      if (plan.status !== 'ready') throw new Error('not ready');
      render(
        <StatelessWidget
          prepared={widget}
          env={env}
          state={{ view }}
          onStateChange={() => {}}
          // Loading: the real header over skeleton rows.
          results={results(plan.requests.length, { isLoading: true, isRefetching: false, isError: false })}
          onRetry={() => {}}
          scope="org"
          columnActions={columnActions}
        />,
      );
      return screen.getAllByRole('columnheader');
    }

    it("shows the host's control in every column's header, for that column", () => {
      const headers = renderAgents(id => <button type="button" aria-label={`${id} settings`} />);
      const action = (header: HTMLElement) =>
        within(header)
          .queryByRole('button', { name: / settings$/ })
          ?.getAttribute('aria-label');

      expect(headers.map(action)).toEqual([
        'name settings',
        'project settings',
        'errorRate settings',
        'p95 settings',
        'tokens settings',
        'cost settings',
        'count settings',
        'change settings',
      ]);
    });

    it('keeps them once the rows load through the real client and React Query', async () => {
      const recorder = recordRequests();
      const { container } = renderInMetrics(
        <DashboardRenderer
          renderWidget={widget => (
            <DashboardHostWidget
              {...widget}
              columnActions={id => <button type="button" aria-label={`${id} settings`} />}
            />
          )}
          definition={{ schemaVersion: 1, rows: [{ widgets: [metricsWidget('breakdown')] }] }}
          scope="org"
        />,
        { scope: SCOPES.org },
      );
      await settle(recorder);
      recorder.stop();
      const card = within(find(container, '[data-widget-id="breakdown"]'));

      // Breakdown by project, loaded: real rows, not skeletons.
      expect(card.getByText('Project p1')).toBeDefined();
      expect(
        card.getAllByRole('columnheader').map(header =>
          within(header)
            .queryByRole('button', { name: / settings$/ })
            ?.getAttribute('aria-label'),
        ),
      ).toEqual([
        'name settings',
        'errorRate settings',
        'p95 settings',
        'tokens settings',
        'cost settings',
        'count settings',
        'change settings',
      ]);
    });

    it('shows nothing extra without them', () => {
      const headers = renderAgents();
      expect(headers).toHaveLength(8);
      // Each header holds only its label: a sort button, or text when the column doesn't sort.
      for (const header of headers) expect(within(header).queryAllByRole('button').length).toBeLessThanOrEqual(1);
      expect(screen.queryAllByRole('button', { name: /settings/ })).toEqual([]);
    });
  });

  it('asks the host to retry from its error card', () => {
    const onRetry = vi.fn();
    const widget = prepared(metricsWidget('breakdown'), undefined);
    const plan = planWidget(widget, env, { view: 0 });
    if (plan.status !== 'ready') throw new Error('not ready');
    render(
      <StatelessWidget
        prepared={widget}
        env={env}
        state={{ view: 0 }}
        onStateChange={() => {}}
        results={results(plan.requests.length, { ...loaded(), isError: true, error: new Error('boom') })}
        onRetry={onRetry}
        scope="project"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  describe('renaming from the title', () => {
    function renderRenamable(
      definition: DashboardWidget,
      onTitleChange: (title: string) => void,
      expand?: DashboardExpand,
    ) {
      const widget = prepared(definition, undefined);
      const plan = planWidget(widget, env, {});
      if (plan.status !== 'ready') throw new Error('not ready');
      render(
        <StatelessWidget
          prepared={widget}
          env={env}
          state={{}}
          onStateChange={() => {}}
          results={results(plan.requests.length, { isLoading: true, isRefetching: false, isError: false })}
          onRetry={() => {}}
          scope="project"
          expand={expand}
          onTitleChange={onTitleChange}
        />,
      );
    }

    it("reports a timeseries widget's new title", () => {
      const onTitleChange = vi.fn();
      const [runs] = metricsWidget('agent-runs').views;
      if (!runs) throw new Error('METRICS_DASHBOARD changed shape');
      renderRenamable({ ...metricsWidget('agent-runs'), title: 'Agent runs', views: [runs] }, onTitleChange);

      const title = screen.getByRole('textbox', { name: 'Widget title' });
      expect(title).toHaveProperty('value', 'Agent runs');
      title.focus();
      fireEvent.change(title, { target: { value: 'Runs this week' } });
      fireEvent.keyDown(title, { key: 'Enter' });
      expect(onTitleChange).toHaveBeenCalledWith('Runs this week');
    });

    it('keeps the title of a widget with several views editable, its views as tabs under it', () => {
      const onTitleChange = vi.fn();
      renderRenamable(metricsWidget('agent-runs'), onTitleChange);
      expect(screen.getAllByRole('tab', { hidden: true }).map(t => t.textContent)).toEqual([
        'Agent runs',
        'Failure rate',
      ]);
      const title = screen.getByRole('textbox', { name: 'Widget title' });
      expect(title).toHaveProperty('value', 'Agent runs');
      title.focus();
      fireEvent.change(title, { target: { value: 'Runs this week' } });
      fireEvent.keyDown(title, { key: 'Enter' });
      expect(onTitleChange).toHaveBeenCalledWith('Runs this week');
    });

    it('keeps the title of a widget that expands editable, and opens the expand page from its action', () => {
      const onTitleChange = vi.fn();
      const expand: DashboardExpand = {
        href: widget => `/query?metric=${widget.id}`,
        LinkComponent: props => <a {...props} />,
      };
      renderRenamable(metricsWidget('token-usage'), onTitleChange, expand);

      const link = screen.getByRole('link', { name: 'Expand Token usage' });
      expect(link.getAttribute('href')).toBe('/query?metric=token-usage');
      const title = screen.getByRole('textbox', { name: 'Widget title' });
      expect(title).toHaveProperty('value', 'Token usage');
      title.focus();
      fireEvent.change(title, { target: { value: 'Tokens this week' } });
      fireEvent.keyDown(title, { key: 'Enter' });
      expect(onTitleChange).toHaveBeenCalledWith('Tokens this week');
    });
  });
});

/** Agent runs, then a trace-aggregate view: a closed view's source must not gate the open one. */
function mixedSourceWidget(): DashboardWidget {
  const [runs] = metricsWidget('agent-runs').views;
  const [ids] = metricsWidget('distinct-ids').views;
  if (!runs || !ids) throw new Error('METRICS_DASHBOARD changed shape');
  return { ...metricsWidget('agent-runs'), id: 'mixed', views: [runs, { ...ids, label: 'Resources' }] };
}

/** KPIs only ever show their first view; a second, trace-aggregate one is never open. */
function kpisWithTraceView(): DashboardWidget {
  const [first] = kpisWidget.views;
  if (!first) throw new Error('kpisWidget changed shape');
  const second: DashboardWidgetView = {
    ...first,
    queries: [...first.queries, { id: 'traces', source: 'traceAggregate', measures: ['count'] }],
  };
  return { ...kpisWidget, views: [first, second] };
}

describe('a widget whose views read different sources', () => {
  const page = {
    window: { start: new Date('2026-10-27T12:00:00Z'), end: new Date(TEST_NOW) },
    filters: { timestamp: { start: new Date('2026-10-27T12:00:00Z'), end: new Date(TEST_NOW) } },
    comparisonLabel: 'vs previous 24h',
  };

  describe('when the server has no trace aggregates', () => {
    const env: DashboardEnvironment = {
      ...page,
      gates: { trace: { status: 'unavailable' }, span: { status: 'unavailable' } },
    };

    it('plans the open metrics view and hides only the trace one', () => {
      const widget = prepared(mixedSourceWidget(), undefined);
      expect(planWidget(widget, env, {}).status).toBe('ready');
      expect(planWidget(widget, env, { view: 1 }).status).toBe('hidden');
    });

    it('plans KPIs from their first view alone', () => {
      expect(planWidget(prepared(kpisWithTraceView(), undefined), env, {}).status).toBe('ready');
    });

    it('shows the open metrics view in DashboardRenderer', async () => {
      serveCapabilities(olderServerCapabilities);
      const { root, sent } = await renderRenderer(mixedSourceWidget(), undefined);
      expect(within(root).getByRole('tab', { name: 'Agent runs' }).getAttribute('aria-selected')).toBe('true');
      expect(sent.some(r => r.includes('/traces/aggregate'))).toBe(false);
    });
  });

  describe('when a filter rules out trace aggregates', () => {
    const env: DashboardEnvironment = {
      ...page,
      gates: { trace: { status: 'unsupported-filter', unsupportedFields: ['serviceName'] }, span: { status: 'ready' } },
    };

    it('plans the open metrics view and blocks only the trace one', () => {
      const widget = prepared(mixedSourceWidget(), undefined);
      expect(planWidget(widget, env, {}).status).toBe('ready');
      expect(planWidget(widget, env, { view: 1 })).toEqual({
        status: 'pending',
        gate: { status: 'unsupported-filter', unsupportedFields: ['serviceName'] },
      });
    });
  });

  describe('when the server has trace aggregates', () => {
    it('loads capabilities only once the trace view is picked, and keeps the pick', async () => {
      const recorder = recordRequests();
      const { container } = renderInMetrics(
        <DashboardRenderer
          renderWidget={widget => <DashboardHostWidget {...widget} />}
          definition={{ schemaVersion: 1, rows: [{ widgets: [mixedSourceWidget()] }] }}
          scope="project"
        />,
      );
      await settle(recorder);
      expect(recorder.sent).not.toContain(CAPABILITIES);

      pickIn(find(container, '[data-widget-id="mixed"]'), 'Resources');
      await settle(recorder);
      recorder.stop();
      expect(recorder.sent).toContain(CAPABILITIES);
      expect(recorder.sent.some(r => r.includes('/traces/aggregate'))).toBe(true);
      expect(within(find(container, '[data-widget-id="mixed"]')).getByText('Resources')).toBeDefined();
    });
  });
});

describe('StatelessWidget range selection', () => {
  // Charts draw, so their buckets can be dragged across: the plot spans the 1200px card.
  useFixedChartSize(1200, 400);
  beforeAll(() => {
    // Base UI ScrollArea calls getAnimations once a ResizeObserver exists; jsdom has no Web Animations API.
    Element.prototype.getAnimations ??= () => [];
  });

  /** A bucket in the middle of the 24h page, and the last one, which ends past now. */
  const MIDDLE = { clientX: 600, clientY: 100 };
  const LAST = { clientX: 1199, clientY: 100 };

  /** Recharts applies pointer moves on the next animation frame. */
  const moveTo = async (chart: Element, at: typeof MIDDLE) => {
    fireEvent.mouseMove(chart, at);
    await act(() => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
  };
  const band = (root: HTMLElement) => root.querySelector('[data-slot="chart-drag-selection"]');

  /**
   * A widget as Platform shows it: `DashboardRenderer` hands it to the host's `renderWidget`, which
   * adds its range handler and renders `StatelessWidget` with the answers, sent through the real
   * client. `view` picks one of its views first.
   */
  async function renderWidget(
    definition: DashboardWidget,
    {
      view,
      onRangeSelect,
      onDrilldown,
    }: { view?: string; onRangeSelect?: OnDashboardRangeSelect; onDrilldown?: OnDashboardDrilldown },
  ) {
    const recorder = recordRequests();
    const { container } = renderInMetrics(
      <DashboardRenderer
        renderWidget={widget => <DashboardHostWidget {...widget} onRangeSelect={onRangeSelect} />}
        definition={{ schemaVersion: 1, rows: [{ widgets: [definition] }] }}
        scope="project"
        onDrilldown={onDrilldown}
      />,
    );
    await settle(recorder);
    const root = find(container, `[data-widget-id="${definition.id}"]`);
    if (view) {
      pickIn(root, view);
      await settle(recorder);
    }
    recorder.stop();
    const chart = find(root, '.recharts-wrapper');
    const drag = async (from: typeof MIDDLE, to: typeof MIDDLE) => {
      await moveTo(chart, from);
      fireEvent.mouseDown(chart, from);
      await moveTo(chart, to);
    };
    const click = async (at: typeof MIDDLE) => {
      await moveTo(chart, at);
      fireEvent.mouseDown(chart, at);
      fireEvent.mouseUp(chart, at);
      fireEvent.click(chart, at);
    };
    return { root, chart, drag, click };
  }
  const renderAgentRuns = (view: string, handlers: Parameters<typeof renderWidget>[1]) =>
    renderWidget(metricsWidget('agent-runs'), { ...handlers, view });

  describe.each([
    ['bars', 'Agent runs'],
    ['a line', 'Failure rate'],
  ])('when the chart draws %s', (_chart, view) => {
    describe('when the host passes onRangeSelect', () => {
      describe('when the user drags from a bucket to the last one', () => {
        it('reports the range from the start of the bucket the drag started on', async () => {
          const onRangeSelect = vi.fn<OnDashboardRangeSelect>();
          const onDrilldown = vi.fn<OnDashboardDrilldown>();
          const { drag, click } = await renderAgentRuns(view, { onRangeSelect, onDrilldown });
          // A click opens the bucket under the pointer, over that bucket's window.
          await click(MIDDLE);
          const clicked = onDrilldown.mock.calls[0]?.[1].window;
          if (!clicked) throw new Error('the click opened no bucket');

          await drag(MIDDLE, LAST);
          fireEvent.mouseUp(window);

          expect(onRangeSelect.mock.calls[0]?.[0].from).toEqual(clicked.from);
        });

        it("ends the range at the end of the page's window, not past now", async () => {
          const onRangeSelect = vi.fn<OnDashboardRangeSelect>();
          const { drag } = await renderAgentRuns(view, { onRangeSelect });

          await drag(MIDDLE, LAST);
          fireEvent.mouseUp(window);

          expect(onRangeSelect.mock.calls[0]?.[0].to).toEqual(new Date(TEST_NOW));
        });

        it('shades the dragged buckets until the release', async () => {
          const { root, drag } = await renderAgentRuns(view, { onRangeSelect: vi.fn() });

          await drag(MIDDLE, LAST);
          const shaded = band(root);
          fireEvent.mouseUp(window);
          await act(() => new Promise(requestAnimationFrame));

          expect(shaded).not.toBeNull();
          expect(band(root)).toBeNull();
        });

        it('does not open the bucket the drag ends on', async () => {
          const onDrilldown = vi.fn<OnDashboardDrilldown>();
          const { chart, drag } = await renderAgentRuns(view, { onRangeSelect: vi.fn(), onDrilldown });

          await drag(MIDDLE, LAST);
          fireEvent.mouseUp(chart, LAST);
          fireEvent.click(chart, LAST);

          expect(onDrilldown).not.toHaveBeenCalled();
        });
      });

      describe('when the user clicks one bucket', () => {
        it('opens it and reports no range', async () => {
          const onRangeSelect = vi.fn<OnDashboardRangeSelect>();
          const onDrilldown = vi.fn<OnDashboardDrilldown>();
          const { click } = await renderAgentRuns(view, { onRangeSelect, onDrilldown });

          await click(MIDDLE);

          expect(onDrilldown).toHaveBeenCalledTimes(1);
          expect(onRangeSelect).not.toHaveBeenCalled();
        });
      });
    });

    describe('when the host passes no onRangeSelect', () => {
      it('shows no selection while the user drags', async () => {
        const { root, drag } = await renderAgentRuns(view, {});

        await drag(MIDDLE, LAST);

        expect(band(root)).toBeNull();
      });
    });
  });

  describe('when the chart draws scores', () => {
    describe('when the host passes onRangeSelect', () => {
      describe('when the user drags from a bucket to the last one', () => {
        it("reports the range up to the end of the page's window", async () => {
          const onRangeSelect = vi.fn<OnDashboardRangeSelect>();
          const { drag } = await renderWidget(scoresWidget, { onRangeSelect });

          await drag(MIDDLE, LAST);
          fireEvent.mouseUp(window);

          expect(onRangeSelect.mock.calls[0]?.[0].to).toEqual(new Date(TEST_NOW));
        });

        it('starts the range on the hour a bucket starts, inside the window', async () => {
          const onRangeSelect = vi.fn<OnDashboardRangeSelect>();
          const { drag } = await renderWidget(scoresWidget, { onRangeSelect });

          await drag(MIDDLE, LAST);
          fireEvent.mouseUp(window);

          const from = onRangeSelect.mock.calls[0]?.[0].from;
          // The 24h page's hourly buckets: the middle one starts around midnight, on the hour.
          expect(from?.toISOString()).toMatch(/^2026-10-2[78]T\d{2}:00:00\.000Z$/);
          expect(from && from > new Date('2026-10-27T12:00:00Z')).toBe(true);
        });
      });
    });

    describe('when the host passes no onRangeSelect', () => {
      it('shows no selection while the user drags', async () => {
        const { root, drag } = await renderWidget(scoresWidget, {});

        await drag(MIDDLE, LAST);

        expect(band(root)).toBeNull();
      });
    });
  });
});
