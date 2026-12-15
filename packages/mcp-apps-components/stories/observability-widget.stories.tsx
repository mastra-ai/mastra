import type { Meta, StoryObj } from '@storybook/react-vite';
import { QUERY_OBSERVABILITY_TOOL } from '../src/apps/observability-widget/tool';
import { toObservabilityDashboard } from '../src/observability-dashboard';
import type { ObservabilityDashboardInput } from '../src/observability-dashboard';
import { renderMcpApp, toolResult } from './mcp-app-story';
import type { McpAppStoryArgs, ToolHandler } from './mcp-app-story';

type Dashboard = ObservabilityDashboardInput['dashboard'];
type Widget = Dashboard['rows'][number]['widgets'][number];

const AGENTS = ['weather-agent', 'support-agent', 'research-agent'];

const healthKpis: Widget = {
  title: 'Health',
  kpis: {
    items: [
      {
        label: 'Agent runs',
        icon: 'bot',
        format: 'count',
        value: { traceAggregate: { measure: 'count', compare: 'previousWindow' } },
      },
      {
        label: 'p95 latency',
        format: 'duration',
        lowerIsBetter: true,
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
};

/** One stacked series per agent: a series adds up every group it reads, so each one picks its own. */
const runsByAgent: Widget = {
  title: 'Runs by agent',
  timeseries: {
    chart: 'stackedBar',
    format: 'count',
    series: AGENTS.map(agent => ({
      label: agent,
      value: { traceAggregate: { measure: 'count', groupBy: ['entityName'], groups: [agent] } },
    })),
  },
};

const p95Latency: Widget = {
  title: 'p95 latency',
  timeseries: {
    chart: 'line',
    format: 'duration',
    series: [{ label: 'p95', value: { traceAggregate: { measure: 'duration.p95' } } }],
  },
};

/** A dashboard as the model writes it, holding one widget. */
const dashboardOf = (widget: Widget): Dashboard => ({ rows: [{ widgets: [widget] }] });

const INTERVAL_MS: Record<string, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '1d': 86_400_000,
};

/** A stable pseudo-random number in [0, 1) for `seed`, so charts look the same on every reload. */
const noise = (seed: number) => {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
};

/** Plausible measures for one agent (or all of them) at `hour`, following a daily cycle with a little jitter. */
function measuresOf(measures: string[], hour: number, agent: number, hours: number, previous: boolean) {
  const daily = Math.sin((hour / 24) * 2 * Math.PI);
  const perHour = 30 - agent * 8 + daily * 10 + noise(hour + agent * 97) * 4;
  const count = Math.max(0, Math.round(perHour * hours * (previous ? 0.8 : 1)));
  const values: Record<string, number> = {
    count,
    errorCount: Math.round(count * (previous ? 0.05 : 0.04)),
    'duration.p95': Math.round((1800 + daily * 250 + noise(hour + 0.5) * 80) * (previous ? 1.15 : 1)),
  };
  return Object.fromEntries(measures.map(measure => [measure, values[measure] ?? 0]));
}

type AggregateArgs = {
  measures: string[];
  groupBy?: string[];
  interval?: string;
  timeRange: { from: string; to: string };
};

/** Answers `aggregateTraces` with rows per agent (when grouped) and per bucket (when bucketed) over the asked window. */
function aggregateTraces({ measures, groupBy = [], interval, timeRange }: AggregateArgs) {
  const from = Date.parse(timeRange.from);
  const to = Date.parse(timeRange.to);
  // The window before the page's reads a little worse, so the KPIs show a change.
  const previous = to < Date.now() - 60_000;
  const groups = groupBy.includes('entityName') ? AGENTS : [undefined];
  const step = interval ? INTERVAL_MS[interval]! : undefined;
  const buckets = step
    ? Array.from({ length: Math.ceil((to - from) / step) }, (_, i) => Math.floor(from / step) * step + i * step)
    : [undefined];
  const rows = groups.flatMap((agent, g) =>
    buckets.map(bucket => ({
      ...(agent ? { dimensions: { entityName: agent } } : {}),
      ...(bucket === undefined ? {} : { bucket: new Date(bucket).toISOString() }),
      measures: measuresOf(
        measures,
        Math.floor((bucket ?? to) / 3_600_000),
        g,
        ((bucket === undefined ? to - from : step) ?? 0) / 3_600_000,
        previous,
      ),
    })),
  );
  return { rows, truncated: false };
}

const queryObservability: ToolHandler = ({ action, args }) => {
  if (action !== 'aggregateTraces') throw new Error(`No data for ${String(action)} in this story`);
  return { data: aggregateTraces(args as AggregateArgs) };
};

/** Args opening a dashboard of `widget` over `datePreset`. */
const opening = (widget: Widget, datePreset: '24h' | '7d' = '7d') => {
  const dashboard = dashboardOf(widget);
  return {
    toolInput: { dashboard, datePreset },
    toolResult: toolResult(toObservabilityDashboard({ dashboard, datePreset })),
  };
};

/** The observability widget, opened by `showObservabilityDashboard` and reading each widget with the app-only `queryObservability`. */
const meta = {
  title: 'Apps/Observability widget',
  render: renderMcpApp,
  args: {
    app: 'observability-widget',
    toolName: 'showObservabilityDashboard',
    ...opening(healthKpis),
    tools: { [QUERY_OBSERVABILITY_TOOL]: queryObservability },
    capabilities: { serverTools: {} },
  },
} satisfies Meta<McpAppStoryArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Kpis: Story = {};

export const RunsByAgent: Story = { args: opening(runsByAgent) };

export const RunsByAgentLast24Hours: Story = { args: opening(runsByAgent, '24h') };

export const Latency: Story = { args: opening(p95Latency) };

export const Loading: Story = {
  args: { ...opening(runsByAgent), tools: { [QUERY_OBSERVABILITY_TOOL]: () => new Promise(() => {}) } },
};

export const NoData: Story = {
  args: {
    ...opening(runsByAgent),
    tools: { [QUERY_OBSERVABILITY_TOOL]: () => ({ data: { rows: [], truncated: false } }) },
  },
};

export const ReadFails: Story = {
  args: {
    ...opening(runsByAgent),
    tools: {
      [QUERY_OBSERVABILITY_TOOL]: () => {
        throw new Error('Observability data is temporarily unavailable; try again');
      },
    },
  },
};
