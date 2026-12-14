import type {
  AggregateAnnotationsResponse,
  DashboardWidget,
  GetObservabilityCapabilitiesResponse,
} from '@mastra/client-js';
import { traceAggregateCapabilities } from '../../../metrics/components/__tests__/fixtures/trace-aggregate';
import { TEST_NOW } from '../equality-harness';

/** A store that answers `/observability/annotations/aggregate`, alongside trace aggregates. */
export const annotationCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceAggregateCapabilities,
  capabilities: { ...traceAggregateCapabilities.capabilities, annotationAggregate: true },
};

export const noAnnotations: AggregateAnnotationsResponse = { rows: [], truncated: false };

export const helpfulCurrent: AggregateAnnotationsResponse = {
  rows: [{ measures: { count: 40, 'value.trueRate': 0.75 } }],
  truncated: false,
};

export const helpfulPrevious: AggregateAnnotationsResponse = {
  rows: [{ measures: { count: 20, 'value.trueRate': 0.5 } }],
  truncated: false,
};

export const fieldRows: AggregateAnnotationsResponse = {
  rows: [
    { dimensions: { key: 'accuracy' }, measures: { count: 12, 'value.avg': 0.8 } },
    { dimensions: { key: 'tone' }, measures: { count: 30, 'value.avg': 0.4 } },
  ],
  truncated: false,
};

const hourAgo = new Date(new Date(TEST_NOW).getTime() - 3_600_000);
hourAgo.setUTCMinutes(0, 0, 0);

/** Hourly counts per field that hit the row cap. */
export const truncatedFieldBuckets: AggregateAnnotationsResponse = {
  rows: [
    { bucket: hourAgo.toISOString(), dimensions: { key: 'accuracy' }, measures: { count: 12 } },
    { bucket: hourAgo.toISOString(), dimensions: { key: 'tone' }, measures: { count: 30 } },
  ],
  truncated: true,
};

export const kpisWidget: DashboardWidget = {
  id: 'feedback',
  span: 12,
  kind: 'kpis',
  views: [
    {
      queries: [
        {
          id: 'helpful',
          source: 'annotationAggregate',
          where: { key: 'helpful' },
          measures: ['count', 'value.trueRate'],
          compare: 'previousWindow',
        },
      ],
      options: {
        items: [
          { label: 'Answers', format: 'count', value: { query: 'helpful', measure: 'count' } },
          { label: 'Helpful', format: 'percent', value: { query: 'helpful', measure: 'value.trueRate' } },
        ],
      },
    },
  ],
};

export const tableWidget: DashboardWidget = {
  id: 'fields',
  span: 12,
  kind: 'table',
  views: [
    {
      queries: [{ id: 'fields', source: 'annotationAggregate', groupBy: ['key'], measures: ['count', 'value.avg'] }],
      columns: [
        { id: 'name', label: 'Field', options: { type: 'name' } },
        {
          id: 'count',
          label: 'Annotations',
          options: { type: 'value', value: { query: 'fields', measure: 'count' }, format: 'count' },
        },
        {
          id: 'avg',
          label: 'Average',
          options: { type: 'value', value: { query: 'fields', measure: 'value.avg' }, format: 'score' },
        },
      ],
      options: { groupBy: ['key'], defaultSort: { column: 'count', direction: 'desc' }, ariaLabel: 'Fields' },
    },
  ],
};

export const timeseriesWidget: DashboardWidget = {
  id: 'per-field',
  span: 12,
  kind: 'timeseries',
  views: [
    {
      queries: [{ id: 'per-field', source: 'annotationAggregate', groupBy: ['key'], measures: ['count'] }],
      options: {
        chart: 'stackedBar',
        format: 'count',
        total: { value: 'total' },
        series: [{ dataKey: 'count', label: 'Annotations', value: { query: 'per-field', measure: 'count' } }],
      },
    },
  ],
};
