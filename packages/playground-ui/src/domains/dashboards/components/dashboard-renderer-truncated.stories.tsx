import { MastraReactProvider } from '@mastra/react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getResponse, http, HttpResponse } from 'msw';
import { useState } from 'react';
import { STORY_BASE_URL } from '../../../../.storybook/fixtures/dashboards';
import { MetricsProvider } from '../../metrics/hooks/use-metrics';
import { DashboardHostWidget } from '../__tests__/fixtures/dashboard-host-widget';
import { DashboardRenderer } from './dashboard-renderer';

const HOUR = 3_600_000;
const AGENTS = ['Code Agent', 'Explore Subagent', 'Reflector', 'Planner', 'Reviewer'];

/** Hourly cost per agent for the asked range, answered as the server does when more agents exist than `limit`. */
const handlers = (truncated: boolean) => [
  http.get(`${STORY_BASE_URL}/api/observability/capabilities`, () =>
    HttpResponse.json({
      observabilityStorageType: 'ObservabilityStorageDuckDB',
      capabilities: { metrics: true, traceAggregate: true },
    }),
  ),
  http.post(`${STORY_BASE_URL}/api/observability/traces/aggregate`, async ({ request }) => {
    const { timeRange } = (await request.json()) as { timeRange: { from: string; to: string } };
    const from = Math.ceil(Date.parse(timeRange.from) / HOUR) * HOUR;
    const to = Date.parse(timeRange.to);
    const rows = [];
    for (let t = from, i = 0; t < to; t += 6 * HOUR, i++)
      for (const [a, entityName] of AGENTS.entries())
        rows.push({
          bucket: new Date(t).toISOString(),
          dimensions: { entityName },
          measures: { 'cost.sum': (AGENTS.length - a) * (0.4 + Math.abs(Math.sin((i + a) / 3))) },
        });
    return HttpResponse.json({ rows, truncated });
  }),
];

const definition = {
  schemaVersion: 1 as const,
  rows: [
    {
      widgets: [
        {
          id: 'cost',
          span: 6 as const,
          kind: 'timeseries',
          title: 'Cost by agent',
          views: [
            {
              queries: [
                {
                  id: 'cost',
                  source: 'traceAggregate' as const,
                  measures: ['cost.sum' as const],
                  groupBy: ['entityName' as const],
                  limit: 100,
                },
              ],
              options: {
                chart: 'stackedBar',
                format: 'usd',
                series: [{ dataKey: 'cost', label: 'Cost', value: { query: 'cost', measure: 'cost.sum' } }],
              },
            },
          ],
        },
      ],
    },
  ],
};

function Host({ truncated }: { truncated: boolean }) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    return (
      (await getResponse(handlers(truncated), request)) ?? HttpResponse.json({ error: 'Not mocked' }, { status: 404 })
    );
  };
  return (
    <MastraReactProvider baseUrl={STORY_BASE_URL} customFetch={fetcher}>
      <QueryClientProvider client={queryClient}>
        <MetricsProvider preset="7d" filterTokens={[]} onPresetChange={() => {}} onFilterTokensChange={() => {}}>
          <div className="p-4">
            <DashboardRenderer
              renderWidget={widget => <DashboardHostWidget {...widget} />}
              definition={definition}
              scope="project"
            />
          </div>
        </MetricsProvider>
      </QueryClientProvider>
    </MastraReactProvider>
  );
}

const meta: Meta<typeof Host> = {
  title: 'Dashboards/DashboardRenderer/Truncated chart',
  component: Host,
  parameters: { layout: 'fullscreen' },
  argTypes: { truncated: { description: 'Whether the trace read left groups out.' } },
  args: { truncated: true },
};

export default meta;

type Story = StoryObj<typeof Host>;

/** A 7-day chart of cost by agent, written as MCP tools write it (`limit: 100`), lowered to fit and truncated. */
export const Truncated: Story = {};

/** The same chart when every group fit: no note. */
export const Complete: Story = { args: { truncated: false } };
