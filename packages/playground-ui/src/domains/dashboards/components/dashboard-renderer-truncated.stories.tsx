import type { AggregateTracesResponse } from '@mastra/client-js';
import { MastraReactProvider } from '@mastra/react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getResponse, http, HttpResponse } from 'msw';
import type { ComponentProps } from 'react';
import { useState } from 'react';
import { z } from 'zod';
import { STORY_BASE_URL } from '../../../../.storybook/fixtures/dashboards';
import { MetricsProvider } from '../../metrics/hooks/use-metrics';
import { DashboardHostWidget } from '../__tests__/fixtures/dashboard-host-widget';
import { DashboardRenderer } from './dashboard-renderer';

const HOUR = 3_600_000;
const STEP = 6 * HOUR;
const AGENTS = ['Code Agent', 'Explore Subagent', 'Reflector', 'Planner', 'Reviewer'];

const askedRange = z.object({ timeRange: z.object({ from: z.string(), to: z.string() }) });

/** Cost per agent every six hours over `from`..`to`, as the server answers when more agents exist than `limit`. */
function costByAgent(from: number, to: number, truncated: boolean): AggregateTracesResponse {
  const first = Math.ceil(from / HOUR) * HOUR;
  const starts = Array.from({ length: Math.ceil((to - first) / STEP) }, (_, i) => first + i * STEP);
  const rows = starts.flatMap((start, i) =>
    AGENTS.map((entityName, rank) => ({
      bucket: new Date(start).toISOString(),
      dimensions: { entityName },
      measures: { 'cost.sum': (AGENTS.length - rank) * (0.4 + Math.abs(Math.sin((i + rank) / 3))) },
    })),
  );
  return { rows, truncated };
}

const handlers = (truncated: boolean) => [
  http.get(`${STORY_BASE_URL}/api/observability/capabilities`, () =>
    HttpResponse.json({
      observabilityStorageType: 'ObservabilityStorageDuckDB',
      capabilities: { metrics: true, traceAggregate: true },
    }),
  ),
  http.post(`${STORY_BASE_URL}/api/observability/traces/aggregate`, async ({ request }) => {
    const { timeRange } = askedRange.parse(await request.json());
    return HttpResponse.json(costByAgent(Date.parse(timeRange.from), Date.parse(timeRange.to), truncated));
  }),
];

type Definition = ComponentProps<typeof DashboardRenderer>['definition'];

const definition: Definition = {
  schemaVersion: 1,
  rows: [
    {
      widgets: [
        {
          id: 'cost',
          span: 6,
          kind: 'timeseries',
          title: 'Cost by agent',
          views: [
            {
              queries: [
                { id: 'cost', source: 'traceAggregate', measures: ['cost.sum'], groupBy: ['entityName'], limit: 100 },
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
