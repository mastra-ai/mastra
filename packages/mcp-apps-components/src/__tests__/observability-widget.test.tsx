/**
 * @vitest-environment jsdom
 */
import type { DashboardWidget } from '@mastra/core/storage/dashboards';
import {
  countTraceAggregateBuckets,
  TRACE_AGGREGATE_INTERVALS,
  TRACE_AGGREGATE_MAX_ROWS,
} from '@mastra/core/storage/trace-aggregate-limits';
import type { DashboardRequest } from '@mastra/playground-ui/domains/dashboards';
import type { Client, Transport } from '@modelcontextprotocol/client';
import { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { ObservabilityWidget } from '../apps/observability-widget/observability-widget';
import type { ObservabilityReadAction } from '../apps/observability-widget/tool';
import {
  OBSERVABILITY_WIDGET_PINNED_CONTEXT_KEY,
  OBSERVABILITY_WIDGET_VIEW_CONTEXT_KEY,
  observabilityWidgetHost,
} from '../host';
import type { McpAppRef, ObservabilityWidgetConfigure, ObservabilityWidgetPin, ObservabilityWidgetView } from '../host';
import type { ObservabilityDashboardInput } from '../observability-dashboard';
import { serveAndConnect } from './greeting-server';
import { agentRunsChart, agentRunsKpi, draftOf, observabilityServer } from './observability-server';

const hosts: Awaited<ReturnType<typeof serveAndConnect>>[] = [];
afterEach(async () => {
  document.documentElement.className = '';
  // The app reports its size to the host on the next animation frame; let that land before the
  // app unmounts and closes its connection, as it would in an iframe that stays open.
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  await Promise.all(hosts.splice(0).map(host => host.close()));
});

/** Whether `value` is made only of JSON values, as a tool call's arguments must be (no `Date`). */
const isJson = (value: unknown): boolean =>
  value === null ||
  ['string', 'number', 'boolean'].includes(typeof value) ||
  (Array.isArray(value) && value.every(isJson)) ||
  (typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.values(value).every(isJson));

/**
 * Calls the opening tool on a real MCP server, then renders the app as an iframe would run it, with
 * `window.parent` played by an `AppBridge` that hands the app that tool's result and forwards its
 * tool calls back to the server. Only the `postMessage` wire is stubbed.
 */
async function openWidget(
  mcp: ReturnType<typeof observabilityServer>,
  toolArguments: ObservabilityDashboardInput,
  hostContext: Record<string, unknown> = {},
  capabilities: ConstructorParameters<typeof AppBridge>[2] = { serverTools: {} },
  edit: (structuredContent: Record<string, unknown>) => Record<string, unknown> = content => content,
) {
  const host = await serveAndConnect(mcp.server);
  hosts.push(host);
  const client: Client = host.client;
  const opened = await client.callTool({ name: 'showObservabilityDashboard', arguments: toolArguments });
  const result = { ...opened, structuredContent: edit(opened.structuredContent as Record<string, unknown>) };

  const parent = { postMessage: (message: unknown) => hostTransport.onmessage?.(structuredClone(message) as never) };
  Object.defineProperty(window, 'parent', { configurable: true, get: () => parent });
  const hostTransport: Transport = {
    start: async () => {},
    close: async () => {},
    send: async message => {
      const event = new MessageEvent('message', { data: structuredClone(message) });
      Object.defineProperty(event, 'source', { value: parent });
      window.dispatchEvent(event);
    },
  };
  const bridge = new AppBridge(client, { name: 'test-host', version: '1.0.0' }, capabilities, { hostContext });
  bridge.oninitialized = () => void bridge.sendToolResult(result as Parameters<AppBridge['sendToolResult']>[0]);
  await bridge.connect(hostTransport);
  // Like Codex, refuse a call whose arguments aren't JSON instead of serializing them on the way.
  bridge.oncalltool = async params => {
    if (params.arguments !== undefined && !isJson(params.arguments)) throw new Error('Invalid MCP tool call params');
    return (await client.callTool(params)) as Awaited<ReturnType<NonNullable<AppBridge['oncalltool']>>>;
  };

  render(<ObservabilityWidget />);
  return bridge;
}

/** A one-row dashboard holding `widgets`, written as the model writes them. */
const dashboardOf = (...widgets: DashboardWidget[]): ObservabilityDashboardInput['dashboard'] => ({
  rows: [{ widgets: widgets.map(draftOf) }],
});

const windowOf = (call: { args: Record<string, unknown> } | undefined) => {
  const { start, end } = (call!.args as { filters: { timestamp: { start: string; end: string } } }).filters.timestamp;
  return Date.parse(end) - Date.parse(start);
};
const DAY = 24 * 60 * 60 * 1000;

// A server that allows only `OBSERVABILITY_READ_ACTIONS` must still answer every read a widget plans.
it('lists every client method the app can send as an action, and nothing else', () => {
  expectTypeOf<ObservabilityReadAction>().toEqualTypeOf<DashboardRequest['method']>();
});

it('draws the widget from the answer the server reads for it, over the preset window', async () => {
  const mcp = observabilityServer({
    answers: {
      getMetricAggregate: { data: { value: 693, previousValue: 891, changePercent: -22.2 } },
    },
  });

  await openWidget(mcp, { dashboard: dashboardOf(agentRunsKpi), datePreset: '7d' });

  expect(await screen.findByText('693')).toBeTruthy();
  expect(screen.getByText('Agent runs')).toBeTruthy();
  expect(mcp.calls).toHaveLength(1);
  const [call] = mcp.calls;
  expect(call).toMatchObject({
    action: 'getMetricAggregate',
    args: { name: ['mastra_agent_duration_ms'], aggregation: 'count', comparePeriod: 'previous_period' },
  });
  expect(windowOf(call)).toBe(7 * DAY);
});

it("draws every row's widgets, and one failing read leaves the others drawn", async () => {
  const mcp = observabilityServer({
    answers: {
      getMetricAggregate: { error: 'Not allowed to read aggregates' },
      getMetricTimeSeries: { data: { series: [] } },
    },
  });

  await openWidget(mcp, {
    dashboard: {
      rows: [
        { widgets: [draftOf({ ...agentRunsChart, id: undefined!, title: 'Runs by status' }), draftOf(agentRunsChart)] },
        { widgets: [draftOf({ ...agentRunsKpi, id: undefined! })] },
      ],
    },
  });

  expect(await screen.findByText('Agent runs over time')).toBeTruthy();
  expect(screen.getByText('Runs by status')).toBeTruthy();
  expect(await screen.findByText("Couldn't load")).toBeTruthy();
  const cells = [...document.querySelectorAll('[data-widget-id]')];
  expect(cells.map(cell => cell.getAttribute('data-span'))).toEqual(['6', '6', '12']);
  // The server gave the widgets without an id their own ids.
  const ids = cells.map(cell => cell.getAttribute('data-widget-id'));
  expect(new Set(ids).size).toBe(3);
  expect(ids[1]).toBe(agentRunsChart.id);
  // Both charts ask the same series, so they share one read.
  expect(mcp.calls.map(call => call.action).sort()).toEqual(['getMetricAggregate', 'getMetricTimeSeries']);
});

it("reads over the dashboard's default window and filters when the tool names none", async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 4 } } } });

  await openWidget(mcp, {
    dashboard: {
      defaults: { datePreset: '3d', filters: [{ fieldId: 'environment', value: 'production' }] },
      ...dashboardOf(agentRunsKpi),
    },
  });

  expect(await screen.findByText('4')).toBeTruthy();
  const [call] = mcp.calls;
  expect(call!.args).toMatchObject({ filters: { environment: 'production' } });
  expect(windowOf(call)).toBe(3 * DAY);
});

it('shows the widget as failed, without retrying, when the tool fails the read', async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { error: 'Not allowed to read metrics' } } });

  await openWidget(mcp, { dashboard: dashboardOf(agentRunsKpi) });

  expect(await screen.findByText("Couldn't load")).toBeTruthy();
  expect(mcp.calls).toHaveLength(1);
});

/** A chart of model cost per agent, written as the model writes it: no limit of its own. */
const costByAgent: ObservabilityDashboardInput['dashboard'] = {
  rows: [
    {
      widgets: [
        {
          title: 'Cost by agent',
          timeseries: {
            chart: 'stackedBar',
            format: 'usd',
            series: [{ label: 'Cost', value: { traceAggregate: { measure: 'cost.sum', groupBy: ['entityName'] } } }],
          },
        },
      ],
    },
  ],
};

/** The arguments of a bucketed trace read. */
const seriesArgs = z.object({
  limit: z.number(),
  interval: z.enum(TRACE_AGGREGATE_INTERVALS),
  timeRange: z.object({ from: z.string(), to: z.string() }),
});

/** The rows `call` can return: its `limit` times the buckets of its window. */
const rowsAsked = (call: { args: Record<string, unknown> } | undefined) => {
  const { limit, interval, timeRange } = seriesArgs.parse(call?.args);
  return limit * countTraceAggregateBuckets(Date.parse(timeRange.from), Date.parse(timeRange.to), interval);
};

it.each(['7d', '14d'] as const)("reads a %s trace chart within the server's row cap, so it draws", async datePreset => {
  const mcp = observabilityServer({ answers: { aggregateTraces: { data: { rows: [], truncated: false } } } });

  await openWidget(mcp, { dashboard: costByAgent, datePreset });

  expect(await screen.findByText('Cost by agent')).toBeTruthy();
  await waitFor(() => expect(mcp.calls).toHaveLength(1));
  expect(mcp.calls[0]).toMatchObject({ action: 'aggregateTraces', args: { interval: '1h' } });
  expect(rowsAsked(mcp.calls[0])).toBeLessThanOrEqual(TRACE_AGGREGATE_MAX_ROWS);
  expect(await screen.findByText('No data in this range')).toBeTruthy();
  expect(screen.queryByText("Couldn't load")).toBeNull();
  expect(screen.queryByText(/Showing the top/)).toBeNull();
});

it('says how many groups a chart drew when its read left some out', async () => {
  const mcp = observabilityServer({ answers: { aggregateTraces: { data: { rows: [], truncated: true } } } });

  await openWidget(mcp, { dashboard: costByAgent, datePreset: '7d' });

  await waitFor(() => expect(mcp.calls).toHaveLength(1));
  const { limit } = seriesArgs.parse(mcp.calls[0]?.args);
  expect(limit).toBeLessThan(100);
  expect(await screen.findByText(`Showing the top ${limit}; the rest aren't drawn.`)).toBeTruthy();
});

it('shows why the server refused a read, without offering a retry', async () => {
  const reason = 'The query is invalid: limit: limit × buckets cannot exceed 10000 rows; lower limit or widen interval';
  const mcp = observabilityServer({ answers: { aggregateTraces: { refused: reason } } });

  await openWidget(mcp, { dashboard: costByAgent, datePreset: '7d' });

  expect(await screen.findByText(reason)).toBeTruthy();
  expect(screen.queryByText("Couldn't load this data. Try again in a moment.")).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});

it('offers a retry when the read fails for any other reason', async () => {
  const mcp = observabilityServer({
    answers: { aggregateTraces: { error: 'Observability data is temporarily unavailable; try again' } },
  });

  await openWidget(mcp, { dashboard: costByAgent, datePreset: '7d' });

  expect(await screen.findByText("Couldn't load this data. Try again in a moment.")).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
});

/** Whether `call` reads the window before the page's, which ends where the page's starts. */
const readsPreviousWindow = (call: { args: Record<string, unknown> }) =>
  Date.parse((call.args as { timeRange: { to: string } }).timeRange.to) < Date.now() - 60_000;

it('draws KPIs combining trace measures, each compared with the window before', async () => {
  const mcp = observabilityServer({
    answers: {
      aggregateTraces: call => ({
        data: {
          rows: [
            {
              measures: readsPreviousWindow(call)
                ? { count: 100, errorCount: 10, 'duration.p95': 1200 }
                : { count: 200, errorCount: 10, 'duration.p95': 1500 },
            },
          ],
          truncated: false,
        },
      }),
    },
  });

  await openWidget(mcp, {
    dashboard: {
      rows: [
        {
          widgets: [
            {
              title: 'Health',
              kpis: {
                items: [
                  {
                    label: 'p95 latency',
                    format: 'duration',
                    value: { traceAggregate: { measure: 'duration.p95', compare: 'previousWindow' } },
                  },
                  {
                    label: 'Error rate',
                    format: 'percent',
                    lowerIsBetter: true,
                    value: {
                      ratio: {
                        of: { traceAggregate: { measure: 'errorCount', compare: 'previousWindow' } },
                        over: { traceAggregate: { measure: 'count', compare: 'previousWindow' } },
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    },
  });

  expect(await screen.findByText('1.50s')).toBeTruthy();
  expect(screen.getByText('5.00%')).toBeTruthy();
  // The p95 rose from 1.2s, the error rate fell from 10%: each change is its own figure's.
  await waitFor(() => expect(document.body.textContent).toContain('+25% vs previous 24h (1.20s)'));
  expect(document.body.textContent).toContain('-50% vs previous 24h (10.0%)');
  // Both KPIs read one ungrouped trace aggregate, once per window.
  expect(mcp.calls.map(call => call.action)).toEqual(['aggregateTraces', 'aggregateTraces']);
  expect(mcp.calls[0]!.args).toMatchObject({ measures: ['duration.p95', 'errorCount', 'count'] });
  expect(mcp.calls.filter(readsPreviousWindow)).toHaveLength(1);
});

it('shows no change for a KPI whose parts do not all compare with the window before', async () => {
  const mcp = observabilityServer({
    answers: {
      aggregateTraces: call => ({
        data: {
          rows: [{ measures: readsPreviousWindow(call) ? { count: 100 } : { count: 200, errorCount: 10 } }],
          truncated: false,
        },
      }),
    },
  });

  await openWidget(mcp, {
    dashboard: {
      rows: [
        {
          widgets: [
            {
              title: 'Runs',
              kpis: {
                items: [
                  {
                    label: 'Runs',
                    format: 'count',
                    value: { traceAggregate: { measure: 'count', compare: 'previousWindow' } },
                  },
                  {
                    label: 'Successful runs',
                    format: 'count',
                    value: {
                      minus: [
                        { traceAggregate: { measure: 'count', compare: 'previousWindow' } },
                        // Read over the page's window only: nothing to set against the 100 runs before.
                        { traceAggregate: { measure: 'errorCount' } },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    },
  });

  // Runs' change shows once the previous window has answered, so Successful runs has it too.
  await waitFor(() => expect(document.body.textContent).toContain('+100% vs previous 24h (100)'));
  expect(screen.getByText('190')).toBeTruthy();
  expect(document.body.textContent?.match(/vs previous/g)).toHaveLength(1);
});

it('counts a window with no traces as 0, and leaves its percentiles without a figure', async () => {
  const mcp = observabilityServer({ answers: { aggregateTraces: { data: { rows: [], truncated: false } } } });

  await openWidget(mcp, {
    dashboard: {
      rows: [
        {
          widgets: [
            {
              title: 'Quiet',
              kpis: {
                items: [
                  { label: 'Errors', format: 'count', value: { traceAggregate: { measure: 'errorCount' } } },
                  { label: 'p95 latency', format: 'duration', value: { traceAggregate: { measure: 'duration.p95' } } },
                ],
              },
            },
          ],
        },
      ],
    },
  });

  await waitFor(() => expect(document.body.textContent).toContain('Errors0'));
  expect(document.body.textContent).toContain('p95 latency—');
});

it('draws a line chart of scores and a table, with the colors and empty message they leave out', async () => {
  const mcp = observabilityServer({
    answers: {
      getScoreTimeSeries: { data: { series: [{ name: 'relevance', points: [] }] } },
      aggregateTraces: { data: { rows: [], truncated: false } },
    },
  });

  await openWidget(mcp, {
    dashboard: {
      rows: [
        {
          widgets: [
            {
              title: 'Relevance over time',
              timeseries: {
                chart: 'line',
                format: 'score',
                series: [
                  {
                    label: 'Relevance',
                    value: { scoreTimeSeries: { scorerId: 'relevance', aggregation: 'avg' } },
                  },
                ],
              },
            },
            {
              title: 'Runs by agent',
              table: {
                groupBy: ['entityName'],
                columns: [
                  { dimension: { dimension: 'entityName' } },
                  { label: 'Runs', value: { format: 'count', traceAggregate: {} } },
                ],
              },
            },
          ],
        },
      ],
    },
  });

  expect(await screen.findByText('Relevance over time')).toBeTruthy();
  expect(await screen.findByText('No data')).toBeTruthy();
  expect(screen.queryByText("Couldn't load")).toBeNull();
  await waitFor(() =>
    expect(mcp.calls.find(call => call.action === 'getScoreTimeSeries')?.args).toMatchObject({
      scorerId: 'relevance',
      aggregation: 'avg',
    }),
  );
});

it('says so when the tool returns no dashboard, e.g. because it rejected the one it was given', async () => {
  await openWidget(observabilityServer(), {
    dashboard: { rows: [{ widgets: [{ id: 'broken', kpis: {} } as never] }] },
  });

  // A loader shows until the host hands over the tool's result.
  expect(screen.getByRole('status', { name: 'Loading the dashboard' })).toBeTruthy();
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain("Couldn't draw the dashboard");
  expect(alert.textContent).toContain('The tool returned no dashboard to show');
});

it("follows the host's theme, so a light host doesn't get dark-theme text", async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 1 } } } });

  await openWidget(mcp, { dashboard: dashboardOf(agentRunsKpi) }, { theme: 'light' });

  await screen.findByText('Agent runs');
  // Checked as soon as the dashboard shows: its first frame must not be in the dark theme.
  expect(document.documentElement.classList.contains('light')).toBe(true);
});

const PINNING = { serverTools: {}, updateModelContext: { text: {}, structuredContent: {} } };
const APP: McpAppRef = {
  toolName: 'showObservabilityDashboard',
  toolCallId: 'call-1',
  resourceUri: 'ui://mastra/observability-widget',
};

/**
 * A host that owns the pinned ids through `observabilityWidgetHost`'s `pins`, as a chat would: it
 * hears the app's model context and sends its new ids back.
 */
function pinningHost(view: ObservabilityWidgetView = {}) {
  let pinnedIds: string[] = [];
  const pins: Array<Omit<ObservabilityWidgetPin, 'pinned'>> = [];
  const unpins: string[] = [];
  const host = () =>
    observabilityWidgetHost({
      ...view,
      resourceUri: APP.resourceUri,
      pins: {
        pinnedIds,
        onPin: pin => {
          pins.push(pin);
          pinnedIds = [...pinnedIds, pin.widget.id];
        },
        onUnpin: id => {
          unpins.push(id);
          pinnedIds = pinnedIds.filter(pinned => pinned !== id);
        },
      },
    });
  return {
    pins,
    unpins,
    hostContext: () => host().hostContext!(APP)!,
    pinnedIds: () => pinnedIds,
    connect: (connected: AppBridge) => {
      connected.onupdatemodelcontext = async params => {
        host().onModelContext!(APP, params);
        connected.setHostContext(host().hostContext!(APP) ?? {});
        return {};
      };
    },
  };
}

it.each([
  ['KPI group', agentRunsKpi, 'agent-runs'],
  ['chart', agentRunsChart, 'Agent runs over time'],
])('pins and unpins a %s through the host, which hears the widget and its window', async (_, widget, name) => {
  const mcp = observabilityServer({
    answers: {
      getMetricAggregate: { data: { value: 1 } },
      getMetricTimeSeries: { data: { series: [] } },
    },
  });
  const host = pinningHost();

  host.connect(
    await openWidget(mcp, { dashboard: dashboardOf(widget), datePreset: '7d' }, host.hostContext(), PINNING),
  );

  fireEvent.click(await screen.findByRole('button', { name: `Pin ${name}` }));
  expect(await screen.findByRole('button', { name: `Unpin ${name}` })).toBeTruthy();
  expect(host.pins).toEqual([{ widget: expect.objectContaining(widget), datePreset: '7d' }]);
  expect(host.pinnedIds()).toEqual([widget.id]);

  fireEvent.click(screen.getByRole('button', { name: `Unpin ${name}` }));
  expect(await screen.findByRole('button', { name: `Pin ${name}` })).toBeTruthy();
  expect(host.unpins).toEqual([widget.id]);
  expect(host.pinnedIds()).toEqual([]);
});

it("pins a widget with the dashboard's default filters, so the host can draw it as it was seen", async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 1 } } } });
  const host = pinningHost();
  const filters = [{ fieldId: 'environment', value: 'production' }];

  host.connect(
    await openWidget(
      mcp,
      { dashboard: { defaults: { filters }, ...dashboardOf(agentRunsKpi) } },
      host.hostContext(),
      PINNING,
    ),
  );

  fireEvent.click(await screen.findByRole('button', { name: 'Pin agent-runs' }));
  await screen.findByRole('button', { name: 'Unpin agent-runs' });
  expect(host.pins).toEqual([{ widget: expect.objectContaining(agentRunsKpi), datePreset: '24h', filters }]);
});

const HOST_FILTERS = [{ fieldId: 'environment', value: 'staging' }];

it("reads over the host page's date preset, filters and project instead of the dashboard's, without pins", async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 5 } } } });
  const host = observabilityWidgetHost({
    resourceUri: APP.resourceUri,
    datePreset: '14d',
    filters: HOST_FILTERS,
    project: 'project-1',
  });

  await openWidget(
    mcp,
    {
      dashboard: {
        defaults: { datePreset: '3d', filters: [{ fieldId: 'environment', value: 'production' }] },
        ...dashboardOf(agentRunsKpi),
      },
      datePreset: '7d',
    },
    host.hostContext!(APP),
    PINNING,
  );

  expect(await screen.findByText('5')).toBeTruthy();
  const [call] = mcp.calls;
  expect(call).toMatchObject({ project: 'project-1', args: { filters: { environment: 'staging' } } });
  expect(windowOf(call)).toBe(14 * DAY);
  expect(screen.queryByRole('button', { name: 'Pin agent-runs' })).toBeNull();
});

it('reads again when the host page changes its date preset, filters or project', async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 5 } } } });

  const bridge = await openWidget(
    mcp,
    { dashboard: dashboardOf(agentRunsKpi) },
    observabilityWidgetHost({ resourceUri: APP.resourceUri }).hostContext!(APP),
  );
  await screen.findByText('5');
  expect(mcp.calls).toHaveLength(1);
  expect(mcp.calls[0]!.project).toBeUndefined();
  expect(windowOf(mcp.calls[0])).toBe(DAY);

  bridge.setHostContext(
    observabilityWidgetHost({
      resourceUri: APP.resourceUri,
      datePreset: '30d',
      filters: HOST_FILTERS,
      project: 'project-2',
    }).hostContext!(APP)!,
  );

  await waitFor(() => expect(mcp.calls).toHaveLength(2));
  expect(mcp.calls[1]).toMatchObject({ project: 'project-2', args: { filters: { environment: 'staging' } } });
  expect(windowOf(mcp.calls[1])).toBe(30 * DAY);
});

const timestampOf = (call: { args: Record<string, unknown> } | undefined) =>
  (call!.args as { filters: { timestamp: { start: string; end: string } } }).filters.timestamp;

/** Tags the opened dashboard's widgets with a scope each, as a saved Metrics dashboard tags them. */
const scoped =
  (scopes: Record<string, 'org' | 'project'>) =>
  (content: Record<string, unknown>): Record<string, unknown> => {
    const dashboard = content.dashboard as { rows: { widgets: DashboardWidget[] }[] };
    return {
      ...content,
      dashboard: {
        ...dashboard,
        rows: dashboard.rows.map(row => ({
          widgets: row.widgets.map(widget => ({ ...widget, scope: scopes[widget.id] })),
        })),
      },
    };
  };

it("draws the org's widgets without a project, and the project's once the host passes one", async () => {
  const mcp = observabilityServer({
    answers: { getMetricAggregate: { data: { value: 5 } }, getMetricTimeSeries: { data: { series: [] } } },
  });
  const widgetIds = () => [...document.querySelectorAll('[data-widget-id]')].map(c => c.getAttribute('data-widget-id'));

  const bridge = await openWidget(
    mcp,
    { dashboard: dashboardOf(agentRunsKpi, agentRunsChart) },
    observabilityWidgetHost({ resourceUri: APP.resourceUri }).hostContext!(APP),
    undefined,
    scoped({ [agentRunsKpi.id]: 'org', [agentRunsChart.id]: 'project' }),
  );

  expect(await screen.findByText('5')).toBeTruthy();
  expect(widgetIds()).toEqual([agentRunsKpi.id]);
  expect(mcp.calls.map(call => call.action)).toEqual(['getMetricAggregate']);

  bridge.setHostContext(
    observabilityWidgetHost({ resourceUri: APP.resourceUri, project: 'project-1' }).hostContext!(APP)!,
  );

  expect(await screen.findByText('Agent runs over time')).toBeTruthy();
  expect(widgetIds()).toEqual([agentRunsChart.id]);
  await waitFor(() => expect(mcp.calls).toHaveLength(2));
  expect(mcp.calls[1]).toMatchObject({ action: 'getMetricTimeSeries', project: 'project-1' });
});

// Claude and ChatGPT set no host view, so without the dashboard's own project every read would cover
// the whole org (OBS-967).
it("reads the opened dashboard's project, and draws its project widgets, in a host that sets none", async () => {
  const mcp = observabilityServer({
    project: 'project-2',
    answers: { getMetricAggregate: { data: { value: 5 } }, getMetricTimeSeries: { data: { series: [] } } },
  });

  await openWidget(
    mcp,
    { dashboard: dashboardOf(agentRunsKpi, agentRunsChart) },
    {},
    undefined,
    scoped({ [agentRunsKpi.id]: 'org', [agentRunsChart.id]: 'project' }),
  );

  expect(await screen.findByText('Agent runs over time')).toBeTruthy();
  expect(screen.queryByText('Agent runs')).toBeNull();
  await waitFor(() => expect(mcp.calls).toHaveLength(1));
  expect(mcp.calls[0]).toMatchObject({ action: 'getMetricTimeSeries', project: 'project-2' });
});

it("reads the host page's project over the opened dashboard's, and the dashboard's once the host sets none", async () => {
  const mcp = observabilityServer({ project: 'project-2', answers: { getMetricAggregate: { data: { value: 5 } } } });

  const bridge = await openWidget(
    mcp,
    { dashboard: dashboardOf(agentRunsKpi) },
    observabilityWidgetHost({ resourceUri: APP.resourceUri, project: 'project-1' }).hostContext!(APP),
  );

  await screen.findByText('5');
  expect(mcp.calls[0]!.project).toBe('project-1');

  bridge.setHostContext(observabilityWidgetHost({ resourceUri: APP.resourceUri }).hostContext!(APP)!);
  await waitFor(() => expect(mcp.calls).toHaveLength(2));
  expect(mcp.calls[1]!.project).toBe('project-2');
});

it("reads over the host page's custom date range, as the Metrics page passes it", async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 5 } } } });
  const from = new Date('2026-10-01T00:00:00.000Z');
  const to = new Date('2026-10-04T12:00:00.000Z');

  const bridge = await openWidget(
    mcp,
    { dashboard: dashboardOf(agentRunsKpi), datePreset: '7d' },
    observabilityWidgetHost({ resourceUri: APP.resourceUri, datePreset: 'custom', customRange: { from, to } })
      .hostContext!(APP),
  );

  await screen.findByText('5');
  expect(timestampOf(mcp.calls[0])).toEqual({ start: from.toISOString(), end: to.toISOString() });

  // Only the start moves: the widgets still read the new window.
  const earlier = new Date('2026-09-20T00:00:00.000Z');
  bridge.setHostContext(
    observabilityWidgetHost({ resourceUri: APP.resourceUri, datePreset: 'custom', customRange: { from: earlier, to } })
      .hostContext!(APP)!,
  );
  await waitFor(() => expect(mcp.calls).toHaveLength(2));
  expect(timestampOf(mcp.calls[1])).toEqual({ start: earlier.toISOString(), end: to.toISOString() });
});

it('reads a custom range without an end up to now, and fails on one that ends before it starts', async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 5 } } } });
  const from = new Date(Date.now() - 2 * DAY);

  const bridge = await openWidget(
    mcp,
    { dashboard: dashboardOf(agentRunsKpi) },
    observabilityWidgetHost({ resourceUri: APP.resourceUri, datePreset: 'custom', customRange: { from } }).hostContext!(
      APP,
    ),
  );

  await screen.findByText('5');
  expect(timestampOf(mcp.calls[0]).start).toBe(from.toISOString());
  expect(Math.abs(Date.parse(timestampOf(mcp.calls[0]).end) - Date.now())).toBeLessThan(60_000);

  bridge.setHostContext(
    observabilityWidgetHost({
      resourceUri: APP.resourceUri,
      datePreset: 'custom',
      customRange: { from: new Date('2026-10-04T00:00:00.000Z'), to: new Date('2026-10-01T00:00:00.000Z') },
    }).hostContext!(APP)!,
  );
  // Drawing the last 24h instead would disagree with the range the host page shows.
  expect(await screen.findByText('The host page sent a custom date range that ends before it starts.')).toBeTruthy();
  expect(mcp.calls).toHaveLength(1);
});

it("fails on host filters it can't read rather than drawing the dashboard's own", async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 5 } } } });

  await openWidget(
    mcp,
    {
      dashboard: {
        ...dashboardOf(agentRunsKpi),
        defaults: { filters: [{ fieldId: 'environment', value: 'production' }] },
      },
    },
    { [OBSERVABILITY_WIDGET_VIEW_CONTEXT_KEY]: { filters: [{ value: 'staging' }] } },
  );

  expect(await screen.findByText(/The host page's filters are invalid/)).toBeTruthy();
  expect(mcp.calls).toHaveLength(0);
});

it("pins a widget with the host page's custom date range", async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 1 } } } });
  const customRange = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-04T12:00:00.000Z' };
  const host = pinningHost({ datePreset: 'custom', customRange });

  host.connect(await openWidget(mcp, { dashboard: dashboardOf(agentRunsKpi) }, host.hostContext(), PINNING));
  await screen.findByText('1');

  fireEvent.click(screen.getByRole('button', { name: 'Pin agent-runs' }));
  await screen.findByRole('button', { name: 'Unpin agent-runs' });
  expect(host.pins).toEqual([{ widget: expect.objectContaining(agentRunsKpi), datePreset: 'custom', customRange }]);
});

it("pins a widget with the host page's date preset, filters and project, without reading it again", async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 1 } } } });
  const host = pinningHost({ datePreset: '3d', filters: HOST_FILTERS, project: 'project-1' });

  host.connect(await openWidget(mcp, { dashboard: dashboardOf(agentRunsKpi) }, host.hostContext(), PINNING));
  await screen.findByText('1');

  fireEvent.click(screen.getByRole('button', { name: 'Pin agent-runs' }));
  await screen.findByRole('button', { name: 'Unpin agent-runs' });
  expect(host.pins).toEqual([
    { widget: expect.objectContaining(agentRunsKpi), datePreset: '3d', filters: HOST_FILTERS, project: 'project-1' },
  ]);
  // The view didn't change, so the pin's new host context leaves the window and its reads alone.
  expect(mcp.calls).toHaveLength(1);
});

// Pinned without its project, the host couldn't tell which project's data the widget showed.
it("pins a widget with the opened dashboard's project when the host sets none", async () => {
  const mcp = observabilityServer({ project: 'project-2', answers: { getMetricAggregate: { data: { value: 1 } } } });
  const host = pinningHost();

  host.connect(await openWidget(mcp, { dashboard: dashboardOf(agentRunsKpi) }, host.hostContext(), PINNING));
  await screen.findByText('1');

  fireEvent.click(screen.getByRole('button', { name: 'Pin agent-runs' }));
  await screen.findByRole('button', { name: 'Unpin agent-runs' });
  expect(host.pins).toEqual([
    { widget: expect.objectContaining(agentRunsKpi), datePreset: '24h', project: 'project-2' },
  ]);
});

it('shows the widget as pinned when the host already holds it, and follows the host when it unpins', async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 1 } } } });

  const bridge = await openWidget(
    mcp,
    { dashboard: dashboardOf(agentRunsKpi) },
    { [OBSERVABILITY_WIDGET_PINNED_CONTEXT_KEY]: [agentRunsKpi.id] },
    PINNING,
  );

  expect(await screen.findByRole('button', { name: 'Unpin agent-runs' })).toBeTruthy();
  bridge.setHostContext({ [OBSERVABILITY_WIDGET_PINNED_CONTEXT_KEY]: [] });
  expect(await screen.findByRole('button', { name: 'Pin agent-runs' })).toBeTruthy();
});

it('follows the host again once it answers a click, e.g. when the pin is removed elsewhere', async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 1 } } } });
  const host = pinningHost();
  const bridge = await openWidget(mcp, { dashboard: dashboardOf(agentRunsKpi) }, host.hostContext(), PINNING);
  host.connect(bridge);

  fireEvent.click(await screen.findByRole('button', { name: 'Pin agent-runs' }));
  await screen.findByRole('button', { name: 'Unpin agent-runs' });
  // Unpinned from another page: the host's ids change without the app asking.
  bridge.setHostContext({ [OBSERVABILITY_WIDGET_PINNED_CONTEXT_KEY]: [] });
  expect(await screen.findByRole('button', { name: 'Pin agent-runs' })).toBeTruthy();
});

it('has no pin button when the host sends no pinned ids or takes no structured model context', async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 1 } } } });

  await openWidget(mcp, { dashboard: dashboardOf(agentRunsKpi) }, {}, PINNING);
  await screen.findByText('Agent runs');
  expect(screen.queryByRole('button', { name: /Pin agent-runs/ })).toBeNull();
});

it('has no pin button when the host takes only text model context', async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 1 } } } });

  await openWidget(
    mcp,
    { dashboard: dashboardOf(agentRunsKpi) },
    { [OBSERVABILITY_WIDGET_PINNED_CONTEXT_KEY]: [] },
    { serverTools: {}, updateModelContext: { text: {} } },
  );
  await screen.findByText('Agent runs');
  expect(screen.queryByRole('button', { name: /Pin agent-runs/ })).toBeNull();
});

it('goes back to the host state when the host refuses the update', async () => {
  const mcp = observabilityServer({ answers: { getMetricAggregate: { data: { value: 1 } } } });
  const bridge = await openWidget(
    mcp,
    { dashboard: dashboardOf(agentRunsKpi) },
    { [OBSERVABILITY_WIDGET_PINNED_CONTEXT_KEY]: [] },
    PINNING,
  );
  bridge.onupdatemodelcontext = async () => {
    throw new Error('No pins here');
  };

  fireEvent.click(await screen.findByRole('button', { name: 'Pin agent-runs' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Pin agent-runs' })).toBeTruthy());
  expect(screen.queryByRole('button', { name: 'Unpin agent-runs' })).toBeNull();
});

/** A host that shows its own settings for a widget through `observabilityWidgetHost`'s `onConfigure`. */
function configuringHost(view: ObservabilityWidgetView = {}) {
  const configured: ObservabilityWidgetConfigure[] = [];
  const host = observabilityWidgetHost({
    ...view,
    resourceUri: APP.resourceUri,
    onConfigure: configure => configured.push(configure),
  });
  return {
    configured,
    hostContext: () => host.hostContext!(APP)!,
    connect: (connected: AppBridge) => {
      connected.onupdatemodelcontext = async params => {
        host.onModelContext!(APP, params);
        return {};
      };
    },
  };
}

it.each([
  ['KPI group', agentRunsKpi, 'agent-runs'],
  ['chart', agentRunsChart, 'Agent runs over time'],
])(
  'hands a %s to the host when its settings are clicked, with the window it is drawn over',
  async (_, widget, name) => {
    const mcp = observabilityServer({
      answers: {
        getMetricAggregate: { data: { value: 1 } },
        getMetricTimeSeries: { data: { series: [] } },
      },
    });
    const host = configuringHost();

    host.connect(
      await openWidget(mcp, { dashboard: dashboardOf(widget), datePreset: '7d' }, host.hostContext(), PINNING),
    );

    fireEvent.click(await screen.findByRole('button', { name: `Configure ${name}` }));
    await waitFor(() =>
      expect(host.configured).toEqual([{ widget: expect.objectContaining(widget), datePreset: '7d' }]),
    );
    // The host only configures: no pin button without `pins`.
    expect(screen.queryByRole('button', { name: `Pin ${name}` })).toBeNull();
  },
);

it("hands the host the opened dashboard's project with the widget whose settings are clicked", async () => {
  const mcp = observabilityServer({ project: 'project-2', answers: { getMetricAggregate: { data: { value: 1 } } } });
  const host = configuringHost();

  host.connect(await openWidget(mcp, { dashboard: dashboardOf(agentRunsKpi) }, host.hostContext(), PINNING));

  fireEvent.click(await screen.findByRole('button', { name: 'Configure agent-runs' }));
  await waitFor(() =>
    expect(host.configured).toEqual([
      { widget: expect.objectContaining(agentRunsKpi), datePreset: '24h', project: 'project-2' },
    ]),
  );
});

it('shows no settings button when the host passes no onConfigure', async () => {
  const mcp = observabilityServer({ answers: { getMetricTimeSeries: { data: { series: [] } } } });
  const host = pinningHost();

  host.connect(await openWidget(mcp, { dashboard: dashboardOf(agentRunsChart) }, host.hostContext(), PINNING));

  expect(await screen.findByRole('button', { name: 'Pin Agent runs over time' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Configure/ })).toBeNull();
});
