// @vitest-environment jsdom
import type { AggregateTracesResponse, DashboardWidget } from '@mastra/client-js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentRunsByName,
  agentRunsByProjectAndName,
  agentTokensByName,
  modelSpansByModel,
  previousAgentUsage,
  previousWithRetiredAgent,
  threadResourcesFixture,
  tokensByEnvironment,
  toolCallsByName,
  tracesByEnvironment,
  tracesByProject,
  tracesByProjectAndThread,
  tracesByThread,
  usageByModel,
  usageByThread,
} from '../../metrics/components/__tests__/fixtures/breakdown';
import { agentLatencyFixture, emptyBreakdownFixture } from '../../metrics/components/__tests__/fixtures/metrics';
import {
  aggregateCapabilities,
  distinctIdsSeriesFixture,
  distinctIdsTotalsFixture,
  traceAggregateCapabilities,
} from '../../metrics/components/__tests__/fixtures/trace-aggregate';
import {
  renderInMetrics,
  seedMetrics,
  serveCapabilities,
  serveTraceAggregate,
} from '../../metrics/components/__tests__/metrics-msw';
import { AgentRunsCard } from '../../metrics/components/agent-runs-card';
import { BreakdownCard } from '../../metrics/components/breakdown-card';
import { DistinctIdsCard } from '../../metrics/components/distinct-ids-card';
import { LatencyCard } from '../../metrics/components/latency-card';
import { MetricsKpis } from '../../metrics/components/metrics-kpis';
import { ScoresCard } from '../../metrics/components/scores-card';
import { TokenUsageCard } from '../../metrics/components/token-usage-card';
import type { MetricsScope } from '../../metrics/hooks/use-metrics';
import { DashboardRenderer } from '../components/dashboard-renderer';
import type { DashboardScope, OnDashboardDrilldown } from '../lib/definition';
import { expectSameMarkup, metricsWidget, normalise, pickIn } from './equality-harness';
import { kpisWidget, scoresWidget } from './fixtures/metrics-widgets';
import { useFixedChartSize } from '@/test/chart-size';
import { server } from '@/test/msw-server';
import { TEST_BASE_URL } from '@/test/render';

/** The page's widgets come from `METRICS_DASHBOARD`; the rest aren't on the page. */
const agentRunsWidget = metricsWidget('agent-runs');
const breakdownWidget = metricsWidget('breakdown');
const distinctIdsWidget = metricsWidget('distinct-ids');
const latencyWidget = metricsWidget('latency');
const tokenUsageWidget = metricsWidget('token-usage');

/**
 * Each of today's Metrics cards next to the widget describing it: both must send the same requests
 * (bodies and count) and render the same DOM, at project and org scope. These gate #28714.
 */

const SCOPES: Record<'project' | 'org', MetricsScope | undefined> = {
  project: undefined,
  org: { projectLabel: (id: string) => `Project ${id}` },
};

/** The dashboard scope matching a test's page: an org page is the one that labels projects. */
const dashboardScope = (scope: MetricsScope | undefined): DashboardScope => (scope ? 'org' : 'project');

/** Sorts object keys so two bodies with the same fields compare equal. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

/** Records every request sent while it's on, as `METHOD path?query body`. */
function recordRequests() {
  const sent: string[] = [];
  let inFlight = 0;
  const onStart = ({ request }: { request: Request }) => {
    inFlight++;
    const url = new URL(request.url);
    const line = `${request.method} ${url.pathname}${url.search}`;
    if (request.method === 'GET') {
      sent.push(line);
      return;
    }
    void request
      .clone()
      .text()
      .then(text => sent.push(`${line} ${JSON.stringify(canonical(text ? JSON.parse(text) : null))}`));
  };
  const onEnd = () => {
    inFlight--;
  };
  server.events.on('request:start', onStart);
  server.events.on('response:mocked', onEnd);
  return {
    sent,
    idle: () => inFlight === 0,
    stop: () => {
      server.events.removeListener('request:start', onStart);
      server.events.removeListener('response:mocked', onEnd);
    },
  };
}

/**
 * MIGRATION SCAFFOLD. Comparing `innerHTML` with today's cards pins class names and markup: it proves
 * the widgets reproduce the cards while both exist, and loses its meaning once the cards are deleted.
 * Delete these comparisons with the cards; the behaviour assertions beside them are what stays.
 * `normalise` (the harness's) drops the ids that differ between two trees.
 */

/** Waits until nothing is in flight and the request count has stopped growing. */
async function settle(recorder: ReturnType<typeof recordRequests>) {
  let last = -1;
  await waitFor(
    async () => {
      await act(() => new Promise(r => setTimeout(r, 20)));
      const count = recorder.sent.length;
      const stable = count === last && recorder.idle();
      last = count;
      expect(stable).toBe(true);
    },
    { timeout: 3000 },
  );
}

type Rendered = { root: HTMLElement; sent: string[] };

function find(container: HTMLElement, selector: string): HTMLElement {
  const found = container.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`Nothing matches ${selector}`);
  return found;
}

function rootOf(page: RenderedPage, id: string): Rendered {
  const rendered = page.roots[id];
  if (!rendered) throw new Error(`No ${id} on the page`);
  return rendered;
}

async function renderCard(ui: ReactElement, scope: MetricsScope | undefined): Promise<Rendered> {
  const recorder = recordRequests();
  const { container } = renderInMetrics(<div data-testid="card">{ui}</div>, { scope });
  await settle(recorder);
  recorder.stop();
  return { root: find(container, '[data-testid="card"]'), sent: recorder.sent };
}

async function renderWidget(
  widget: DashboardWidget,
  scope: MetricsScope | undefined,
  onDrilldown: OnDashboardDrilldown = () => {},
): Promise<Rendered> {
  const recorder = recordRequests();
  const { container } = renderInMetrics(
    <DashboardRenderer
      definition={{ schemaVersion: 1, rows: [{ widgets: [widget] }] }}
      scope={dashboardScope(scope)}
      onDrilldown={onDrilldown}
    />,
    { scope },
  );
  await settle(recorder);
  recorder.stop();
  return { root: find(container, `[data-widget-id="${widget.id}"]`), sent: recorder.sent };
}

type RenderedPage = { sent: string[]; roots: Record<string, Rendered> };

async function renderCards(
  cards: Record<string, ReactElement>,
  scope: MetricsScope | undefined,
): Promise<RenderedPage> {
  const recorder = recordRequests();
  const { container } = renderInMetrics(
    <>
      {Object.entries(cards).map(([id, ui]) => (
        <div key={id} data-testid={id}>
          {ui}
        </div>
      ))}
    </>,
    { scope },
  );
  await settle(recorder);
  recorder.stop();
  const roots = Object.fromEntries(
    Object.keys(cards).map(id => [id, { root: find(container, `[data-testid="${id}"]`), sent: [] }]),
  );
  return { sent: recorder.sent, roots };
}

async function renderWidgets(widgets: DashboardWidget[], scope: MetricsScope | undefined): Promise<RenderedPage> {
  const recorder = recordRequests();
  const { container } = renderInMetrics(
    <DashboardRenderer
      definition={{ schemaVersion: 1, rows: [{ widgets }] }}
      scope={dashboardScope(scope)}
      onDrilldown={() => {}}
    />,
    { scope },
  );
  await settle(recorder);
  recorder.stop();
  const roots = Object.fromEntries(
    widgets.map(w => [w.id, { root: find(container, `[data-widget-id="${w.id}"]`), sent: [] }]),
  );
  return { sent: recorder.sent, roots };
}

/** Same requests (as a multiset) and same markup. */
function expectSame(card: Rendered, widget: Rendered) {
  expect(widget.root).not.toBeNull();
  expect(widget.sent.toSorted()).toEqual(card.sent.toSorted());
  expectSameMarkup(card.root, widget.root);
}

/** Opens a view in both, then compares the requests that view sent and the markup it shows. */
async function expectSameView(card: Rendered, widget: Rendered, view: string) {
  for (const side of [card, widget]) {
    const recorder = recordRequests();
    try {
      pickIn(side.root, view);
      await settle(recorder);
    } finally {
      recorder.stop();
    }
    side.sent = recorder.sent;
  }
  expectSame(card, widget);
}

/**
 * As `expectSameView`, for a view reading the requests the open one already answered: the card
 * mounts the view's own chart, which refetches them; the widget keeps them and sends none.
 */
async function expectSameViewFromCache(card: Rendered, widget: Rendered, view: string) {
  for (const side of [card, widget]) {
    const recorder = recordRequests();
    pickIn(side.root, view);
    await settle(recorder);
    recorder.stop();
    side.sent = recorder.sent;
  }
  expect(card.sent.length).toBeGreaterThan(0);
  expect(widget.sent).toEqual([]);
  expectSameMarkup(card.root, widget.root);
}

const noop = () => {};

const API = `${TEST_BASE_URL}/api/observability`;
const now = new Date('2026-10-28T12:00:00Z').getTime();
/** Whether a window ends now (the page's) rather than a window earlier (the previous one). */
const endsNow = (end: unknown) => Math.abs(now - new Date(String(end)).getTime()) < 3_600_000;
const noRows: AggregateTracesResponse = { rows: [], truncated: false };

/** The parts of an aggregate request body these handlers route on. */
type AggregateBody = { groupBy?: string[]; measures?: string[]; where?: unknown; timeRange: { to: string } };
/** The parts of a metrics request body these handlers route on. */
type MetricsBody = {
  name?: string | string[];
  groupBy?: string[];
  aggregation?: string;
  filters?: { timestamp?: { end?: string } };
};

/**
 * Breakdown's answers, by what a request groups on and which window it covers. Neither card nor
 * widget is told which tab asked: the same body gets the same answer.
 */
function serveBreakdown() {
  serveCapabilities(aggregateCapabilities);
  server.use(
    http.post<never, AggregateBody>(`${API}/traces/aggregate`, async ({ request }) => {
      const body = await request.json();
      const by = (body.groupBy ?? []).join();
      if (by === 'projectId') return HttpResponse.json(tracesByProject(['p1', 'p2']));
      if (by.endsWith('environment')) return HttpResponse.json(tracesByEnvironment);
      if (by === 'resourceId,threadId')
        return HttpResponse.json(body.measures?.length === 1 ? threadResourcesFixture : tracesByThread);
      if (by === 'projectId,threadId') return HttpResponse.json(tracesByProjectAndThread);
      return HttpResponse.json(noRows);
    }),
    http.post<never, AggregateBody>(`${API}/spans/aggregate`, async ({ request }) => {
      const body = await request.json();
      const current = endsNow(body.timeRange.to);
      if (JSON.stringify(body.where).includes('tool_call'))
        return HttpResponse.json(current ? toolCallsByName : noRows);
      if (!JSON.stringify(body.where).includes('agent_run')) return HttpResponse.json(noRows);
      if (body.groupBy?.[0] === 'projectId') return HttpResponse.json(agentRunsByProjectAndName);
      return HttpResponse.json(current ? agentRunsByName : previousWithRetiredAgent);
    }),
    http.post<never, MetricsBody>(`${API}/metrics/breakdown`, async ({ request }) => {
      const body = await request.json();
      const current = endsNow(body.filters?.timestamp?.end);
      const by = body.groupBy?.at(-1);
      if (body.aggregation === 'count')
        return HttpResponse.json(by === 'model' ? modelSpansByModel : emptyBreakdownFixture);
      if (by === 'entityName') return HttpResponse.json(current ? agentTokensByName : previousAgentUsage);
      if (by === 'environment') return HttpResponse.json(tokensByEnvironment);
      if (by === 'model') return HttpResponse.json(usageByModel);
      if (by === 'threadId') return HttpResponse.json(usageByThread);
      return HttpResponse.json(emptyBreakdownFixture);
    }),
  );
}

/** Thirty tools, capped by the server; half were called last window, at other counts. */
function serveManyTools() {
  const tool = (i: number, count: number) => ({
    dimensions: { entityName: `tool-${String(i).padStart(2, '0')}` },
    measures: { count, errorCount: i % 4, errorRate: (i % 4) / count, 'duration.p95': 100 * ((i * 7) % 13) },
  });
  server.use(
    http.post<never, AggregateBody>(`${API}/spans/aggregate`, async ({ request }) => {
      const body = await request.clone().json();
      if (!JSON.stringify(body.where).includes('tool_call')) return undefined;
      if (endsNow(body.timeRange.to)) {
        return HttpResponse.json({
          rows: Array.from({ length: 30 }, (_, i) => tool(i, 10 + ((i * 11) % 29))),
          truncated: true,
        });
      }
      return HttpResponse.json({ rows: Array.from({ length: 15 }, (_, i) => tool(i * 2, 5 + i)), truncated: false });
    }),
  );
}

/** Clicks the same control in both; neither may send a request. */
async function clickBoth(card: Rendered, widget: Rendered, role: 'button', name: string | RegExp) {
  for (const side of [card, widget]) {
    const recorder = recordRequests();
    fireEvent.click(within(side.root).getByRole(role, { name }));
    await settle(recorder);
    recorder.stop();
    expect(recorder.sent).toEqual([]);
  }
  expectSameMarkup(card.root, widget.root);
}

const BREAKDOWN_VIEWS = {
  project: ['workflow', 'tool', 'model', 'thread', 'environment', 'agent'],
  org: ['agent', 'workflow', 'tool', 'model', 'thread', 'environment', 'project'],
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-28T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each(Object.entries(SCOPES))('cards and their widgets at %s scope', (_name, scope) => {
  beforeEach(() => {
    seedMetrics();
  });

  describe('KPIs', () => {
    it('shows the run count', async () => {
      const widget = await renderWidget(kpisWidget, scope);
      expect(within(widget.root).getByText('693')).toBeDefined();
    });

    // A token total compares only when every series with tokens now had a figure before, too.
    it.each([
      [
        'tokens only the previous range had',
        {
          mastra_model_total_input_tokens: { value: null, previousValue: 400 },
          mastra_model_total_output_tokens: { value: null, previousValue: null },
        },
      ],
      [
        'a token series the previous range lacked',
        {
          mastra_model_total_input_tokens: { value: null, previousValue: 400 },
          mastra_model_total_output_tokens: { value: 800, previousValue: null },
        },
      ],
    ])('shows %s the same way, with no change', async (_case, tokens: Record<string, object>) => {
      server.use(
        http.post(`${API}/metrics/aggregate`, async ({ request }) => {
          const body = (await request.clone().json()) as { name?: unknown };
          const [name] = Array.isArray(body.name) ? body.name : [];
          const answer = tokens[String(name)];
          return answer ? HttpResponse.json({ changePercent: null, ...answer }) : undefined;
        }),
      );
      const card = await renderCard(<MetricsKpis />, scope);
      const widget = await renderWidget(kpisWidget, scope);
      const tokensCard = (root: HTMLElement) => within(root).getByText('Tokens').closest('.rounded-xl') as HTMLElement;
      expect(within(tokensCard(card.root)).queryAllByText(/%/)).toHaveLength(0);
      expectSameMarkup(card.root, widget.root);
    });
  });

  // Token usage and Agent runs (with its Failure rate view) share one set of requests
  // (`useMetricsActivity`), so a card alone sends all four; compare them as the page shows them, together.
  describe('Token usage and Agent runs', () => {
    const ACTIVITY = ['token-usage', 'agent-runs'];
    const cardsPage = () =>
      renderCards(
        {
          'token-usage': <TokenUsageCard onViewTraces={noop} onTimeRangeClick={noop} />,
          'agent-runs': <AgentRunsCard onViewErrors={noop} onTimeRangeClick={noop} onFailureTimeRangeClick={noop} />,
        },
        scope,
      );
    const widgetsPage = () => renderWidgets([tokenUsageWidget, agentRunsWidget], scope);

    it('sends the cards’ four requests between them', async () => {
      const cards = await cardsPage();
      const widgets = await widgetsPage();
      expect(widgets.sent).toHaveLength(4);
      expect(widgets.sent.toSorted()).toEqual(cards.sent.toSorted());
    });

    it.each(ACTIVITY)('matches the %s card', async id => {
      const cards = await cardsPage();
      const widgets = await widgetsPage();
      expectSame(rootOf(cards, id), rootOf(widgets, id));
    });

    it('matches the Token usage card on the Model cost view', async () => {
      const cards = await cardsPage();
      const widgets = await widgetsPage();
      await expectSameView(rootOf(cards, 'token-usage'), rootOf(widgets, 'token-usage'), 'Model cost');
    });

    it('matches the Agent runs card on the Failure rate view', async () => {
      const cards = await cardsPage();
      const widgets = await widgetsPage();
      await expectSameViewFromCache(rootOf(cards, 'agent-runs'), rootOf(widgets, 'agent-runs'), 'Failure rate');
    });

    it('totals tokens on the Token usage view', async () => {
      const widgets = await widgetsPage();
      expect(within(rootOf(widgets, 'token-usage').root).getByText('1.30K')).toBeDefined();
    });

    it('totals spend on the Model cost view', async () => {
      const widgets = await widgetsPage();
      const tokens = rootOf(widgets, 'token-usage');
      pickIn(tokens.root, 'Model cost');
      expect(await within(tokens.root).findByText('$0.75')).toBeDefined();
    });
  });

  describe('Latency', () => {
    const both = async () => ({
      card: await renderCard(<LatencyCard onViewTraces={noop} onTimeRangeClick={noop} />, scope),
      widget: await renderWidget(latencyWidget, scope),
    });

    it('matches the card', async () => {
      const { card, widget } = await both();
      expectSame(card, widget);
    });

    it.each(['Workflow latency', 'Tool latency'])('matches the card on the %s view', async tab => {
      const { card, widget } = await both();
      await expectSameView(card, widget, tab);
    });

    it('labels the P95 line', async () => {
      const widget = await renderWidget(latencyWidget, scope);
      expect(within(widget.root).getByText('P95')).toBeDefined();
    });

    it('sends one request for a view and says when it has no runs', async () => {
      const widget = await renderWidget(latencyWidget, scope);
      const recorder = recordRequests();
      pickIn(widget.root, 'Workflow latency');
      expect(await within(widget.root).findByText('No data in this range')).toBeDefined();
      await settle(recorder);
      recorder.stop();
      expect(recorder.sent).toHaveLength(1);
    });
  });

  describe('Resources and threads', () => {
    beforeEach(() => {
      serveCapabilities(traceAggregateCapabilities);
      serveTraceAggregate(request =>
        request.interval ? distinctIdsSeriesFixture(request.timeRange) : distinctIdsTotalsFixture,
      );
    });

    it('matches the card', async () => {
      const card = await renderCard(<DistinctIdsCard onTimeRangeClick={noop} />, scope);
      expectSame(card, await renderWidget(distinctIdsWidget, scope));
    });

    it('names the resources line', async () => {
      const widget = await renderWidget(distinctIdsWidget, scope);
      expect(within(widget.root).getAllByText('Resources').length).toBeGreaterThan(0);
    });
  });

  describe('Breakdown', () => {
    beforeEach(() => {
      serveBreakdown();
    });
    const both = async (onRowClick = noop, onDrilldown: OnDashboardDrilldown = noop) => ({
      card: await renderCard(<BreakdownCard onRowClick={onRowClick} />, scope),
      widget: await renderWidget(breakdownWidget, scope, onDrilldown),
    });

    it('matches the card on the view it opens on', async () => {
      const { card, widget } = await both();
      expectSame(card, widget);
    });

    // Org-wide it opens on Projects, with two to compare; a project opens on Agents.
    it(`opens on ${scope ? 'projects' : 'agents'}`, async () => {
      const widget = await renderWidget(breakdownWidget, scope);
      const opened = scope ? 'Projects' : 'Agents';
      expect(within(widget.root).getByRole('tab', { name: opened }).getAttribute('aria-selected')).toBe('true');
    });

    it.each(BREAKDOWN_VIEWS[scope ? 'org' : 'project'])('matches the card on the breakdown by %s', async by => {
      const { card, widget } = await both();
      await expectSameView(card, widget, `Breakdown by ${by}`);
    });

    it.each(['agent', 'tool', 'model', 'thread', 'environment', ...(scope ? ['project'] : [])])(
      'drills into the clicked %s row as the card does',
      async by => {
        const onRowClick = vi.fn();
        const onDrilldown = vi.fn();
        const { card, widget } = await both(onRowClick, onDrilldown);
        for (const side of [card, widget]) {
          const recorder = recordRequests();
          pickIn(side.root, `Breakdown by ${by}`);
          await settle(recorder);
          recorder.stop();
          // The first row under the header.
          const first = within(side.root).getAllByRole('row')[1];
          if (!first) throw new Error(`No rows by ${by}`);
          fireEvent.click(first);
        }
        expect(onRowClick).toHaveBeenCalledTimes(1);
        expect(onDrilldown).toHaveBeenCalledExactlyOnceWith('traces', onRowClick.mock.lastCall?.[0]);
      },
    );

    it.skipIf(scope)('opens the busiest agent’s traces from its row', async () => {
      const onDrilldown = vi.fn();
      const widget = await renderWidget(breakdownWidget, scope, onDrilldown);
      const first = within(widget.root).getAllByRole('row')[1];
      if (!first) throw new Error('No agent rows');
      fireEvent.click(first);
      expect(onDrilldown).toHaveBeenCalledWith(
        'traces',
        expect.objectContaining({ span: expect.objectContaining({ entityName: 'Explore Subagent' }) }),
      );
    });

    describe('with more tools than a page and a capped list', () => {
      beforeEach(() => {
        serveManyTools();
      });
      const toolsView = async () => {
        const { card, widget } = await both();
        await expectSameView(card, widget, 'Breakdown by tool');
        return { card, widget };
      };

      it('matches the card', async () => {
        await toolsView();
      });

      it('says sorting covers only the busiest', async () => {
        const { widget } = await toolsView();
        expect(within(widget.root).getByText('Showing the 500 busiest; sorting covers only these.')).toBeDefined();
      });

      it('pages the rows', async () => {
        const { widget } = await toolsView();
        expect(within(widget.root).getAllByRole('row')).toHaveLength(11);
        expect(within(widget.root).getByRole('button', { name: 'Next' })).toBeDefined();
      });

      // Each header cycles first direction, the other, then back to the default; % Change follows
      // the column sorted last.
      it('sorts as the card does', async () => {
        const { card, widget } = await toolsView();
        for (const header of ['Errors', 'Errors', 'Errors', '% Change', 'P95 latency', '% Change', 'Spans', 'Spans']) {
          await clickBoth(card, widget, 'button', header);
        }
      });

      it('pages as the card does', async () => {
        const { card, widget } = await toolsView();
        await clickBoth(card, widget, 'button', 'Next');
        await clickBoth(card, widget, 'button', '% Change');
      });

      it('sorts by a column on the first click, the other way on the second', async () => {
        const { widget } = await toolsView();
        const errors = within(widget.root).getByRole('button', { name: 'Errors' });
        fireEvent.click(errors);
        expect(errors.closest('[aria-sort]')?.getAttribute('aria-sort')).toBe('descending');
        fireEvent.click(errors);
        expect(errors.closest('[aria-sort]')?.getAttribute('aria-sort')).toBe('ascending');
      });
    });
  });

  describe('Scores', () => {
    it('matches the card', async () => {
      const card = await renderCard(<ScoresCard />, scope);
      expectSame(card, await renderWidget(scoresWidget, scope));
    });

    it('names each scorer', async () => {
      const widget = await renderWidget(scoresWidget, scope);
      expect(within(widget.root).getByText('Answer relevancy')).toBeDefined();
    });
  });
});

/** A view's requests held until released, to compare what each shows while the view loads. */
function holdPercentiles(metric: string) {
  let release = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  server.use(
    http.post<never, MetricsBody>(`${API}/metrics/percentiles`, async ({ request }) => {
      const body = await request.clone().json();
      if (body.name !== metric) return undefined;
      await held;
      return HttpResponse.json(agentLatencyFixture());
    }),
  );
  return release;
}

/** Picks a view in both and returns once each has sent its requests, before answers. */
async function switchWhileLoading(card: Rendered, widget: Rendered, view: string) {
  for (const side of [card, widget]) {
    const recorder = recordRequests();
    pickIn(side.root, view);
    await waitFor(() => expect(recorder.sent.length).toBeGreaterThan(0));
    recorder.stop();
    side.sent = recorder.sent;
  }
}

/** The tooltip shown while hovering the middle of each chart, one after the other. */
async function tooltipsOf(root: HTMLElement) {
  const tips: string[] = [];
  for (const wrapper of root.querySelectorAll('.recharts-wrapper')) {
    fireEvent.mouseMove(wrapper, { clientX: 400, clientY: 100 });
    await act(() => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    const portals = document.body.querySelectorAll('[data-slot="chart-tooltip-portal"]');
    tips.push(normalise([...portals].map(p => p.innerHTML).join('')));
    fireEvent.mouseLeave(wrapper);
    await act(() => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
  }
  return tips;
}

/** Same markup at real size, and the same tooltip on hovering each chart. */
async function expectSameDrawn(card: Rendered, widget: Rendered) {
  expect(card.root.querySelector('.recharts-surface')).not.toBeNull();
  expectSameMarkup(card.root, widget.root);
  const tips = await tooltipsOf(card.root);
  expect(tips.length).toBeGreaterThan(0);
  expect(tips.every(t => t.length > 0)).toBe(true);
  expect(await tooltipsOf(widget.root)).toEqual(tips);
}

describe('Charts drawn at real size', () => {
  useFixedChartSize(800, 300);

  beforeEach(() => {
    seedMetrics();
  });

  describe('Token usage and Agent runs', () => {
    const pages = async () => ({
      cards: await renderCards(
        {
          'token-usage': <TokenUsageCard onViewTraces={noop} onTimeRangeClick={noop} />,
          'agent-runs': <AgentRunsCard onViewErrors={noop} onTimeRangeClick={noop} onFailureTimeRangeClick={noop} />,
        },
        undefined,
      ),
      widgets: await renderWidgets([tokenUsageWidget, agentRunsWidget], undefined),
    });

    it.each(['token-usage', 'agent-runs'])('draws %s as the card does', async id => {
      const { cards, widgets } = await pages();
      await expectSameDrawn(rootOf(cards, id), rootOf(widgets, id));
    });

    it('draws the Token usage card’s Model cost view as the card does', async () => {
      const { cards, widgets } = await pages();
      const card = rootOf(cards, 'token-usage');
      const widget = rootOf(widgets, 'token-usage');
      await expectSameView(card, widget, 'Model cost');
      await expectSameDrawn(card, widget);
    });

    it('draws the Agent runs card’s Failure rate view as the card does', async () => {
      const { cards, widgets } = await pages();
      const card = rootOf(cards, 'agent-runs');
      const widget = rootOf(widgets, 'agent-runs');
      await expectSameViewFromCache(card, widget, 'Failure rate');
      await expectSameDrawn(card, widget);
    });
  });

  it('draws Latency as the card does', async () => {
    await expectSameDrawn(
      await renderCard(<LatencyCard onViewTraces={noop} onTimeRangeClick={noop} />, undefined),
      await renderWidget(latencyWidget, undefined),
    );
  });

  it('draws Scores as the card does', async () => {
    await expectSameDrawn(await renderCard(<ScoresCard />, undefined), await renderWidget(scoresWidget, undefined));
  });

  it('draws Resources and threads as the card does', async () => {
    serveCapabilities(traceAggregateCapabilities);
    serveTraceAggregate(request =>
      request.interval ? distinctIdsSeriesFixture(request.timeRange) : distinctIdsTotalsFixture,
    );
    await expectSameDrawn(
      await renderCard(<DistinctIdsCard onTimeRangeClick={noop} />, undefined),
      await renderWidget(distinctIdsWidget, undefined),
    );
  });

  it('shows a tooltip on hovering a chart', async () => {
    const widget = await renderWidget(latencyWidget, undefined);
    const [tip] = await tooltipsOf(widget.root);
    expect(tip).toContain('P95');
  });
});

describe('Latency switching views, drawn at real size', () => {
  useFixedChartSize(800, 300);

  beforeEach(() => {
    seedMetrics();
  });

  const both = async () => ({
    card: await renderCard(<LatencyCard onViewTraces={noop} onTimeRangeClick={noop} />, undefined),
    widget: await renderWidget(latencyWidget, undefined),
  });

  // Unlike the card, which keeps the last view's chart dimmed: that chart reads as the next view's.
  it('shows a skeleton, not the last view’s chart, while the next loads', async () => {
    holdPercentiles('mastra_workflow_duration_ms');
    const { card, widget } = await both();
    await switchWhileLoading(card, widget, 'Workflow latency');
    expect(widget.sent.toSorted()).toEqual(card.sent.toSorted());
    expect(within(widget.root).getByRole('status', { name: 'Loading chart' })).toBeTruthy();
    expect(widget.root.querySelector('.recharts-surface')).toBeNull();
  });

  it('shows the next view once it loads, as the card does', async () => {
    const release = holdPercentiles('mastra_workflow_duration_ms');
    const { card, widget } = await both();
    await switchWhileLoading(card, widget, 'Workflow latency');
    release();
    await act(() => new Promise(resolve => setTimeout(resolve, 50)));
    expectSameMarkup(card.root, widget.root);
  });

  it('refetches a view opened again, as the card does', async () => {
    const { card, widget } = await both();
    // Workflows have no runs. The card's chart stays mounted from Agents and keeps that view's
    // y-axis under the empty message; the widget's mounts fresh after its skeleton. Same message,
    // different leftover markup, so this step compares requests and what the reader sees.
    for (const side of [card, widget]) {
      const recorder = recordRequests();
      pickIn(side.root, 'Workflow latency');
      await settle(recorder);
      recorder.stop();
      side.sent = recorder.sent;
    }
    expect(widget.sent.toSorted()).toEqual(card.sent.toSorted());
    expect(within(widget.root).getByText('No data in this range')).toBeTruthy();
    expect(within(card.root).getByText('No data in this range')).toBeTruthy();
    await expectSameView(card, widget, 'Agent latency');
    expect(widget.sent).toHaveLength(1);
  });
});
