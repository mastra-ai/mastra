// @vitest-environment jsdom
import type {
  AggregateAnnotationsResponse,
  DashboardWidget,
  GetObservabilityCapabilitiesResponse,
} from '@mastra/client-js';
import { within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PropertyFilterToken } from '../../../ds/components/PropertyFilter/types';
import { traceAggregateCapabilities } from '../../metrics/components/__tests__/fixtures/trace-aggregate';
import { seedMetrics, serveCapabilities } from '../../metrics/components/__tests__/metrics-msw';
import { MetricsProvider } from '../../metrics/hooks/use-metrics';
import { DashboardRenderer } from '../components/dashboard-renderer';
import { API, find, recordRequests, settle, TEST_NOW } from './equality-harness';
import { DashboardHostWidget } from './fixtures/dashboard-host-widget';
import { server } from '@/test/msw-server';
import { renderWithProviders } from '@/test/render';

/**
 * Annotation aggregates are a backend feature: a store that answers `/observability/annotations/aggregate`
 * says so with `capabilities.annotationAggregate`. These tests drive the real client and React Query
 * through MSW, as a dashboard page would.
 */

const annotationCapabilities: GetObservabilityCapabilitiesResponse = {
  ...traceAggregateCapabilities,
  capabilities: { ...traceAggregateCapabilities.capabilities, annotationAggregate: true },
};

const ANNOTATIONS = `${API}/annotations/aggregate`;

type AnnotationBody = { timeRange: { from: string; to: string }; traceWhere?: unknown; groupBy?: string[] };

/** Answers the current window with `current` and the previous one with `previous`. */
function serveAnnotations(current: AggregateAnnotationsResponse, previous: AggregateAnnotationsResponse) {
  const bodies: AnnotationBody[] = [];
  server.use(
    http.post(ANNOTATIONS, async ({ request }) => {
      const body = (await request.json()) as AnnotationBody;
      bodies.push(body);
      const isCurrent = Math.abs(new Date(body.timeRange.to).getTime() - new Date(TEST_NOW).getTime()) < 3_600_000;
      return HttpResponse.json(isCurrent ? current : previous);
    }),
  );
  return bodies;
}

const kpis: DashboardWidget = {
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

const table: DashboardWidget = {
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

async function renderWidget(widget: DashboardWidget, filterTokens: PropertyFilterToken[] = []) {
  const recorder = recordRequests();
  const { container } = renderWithProviders(
    <MetricsProvider preset="24h" filterTokens={filterTokens} onPresetChange={() => {}} onFilterTokensChange={() => {}}>
      <DashboardRenderer
        renderWidget={w => <DashboardHostWidget {...w} />}
        definition={{ schemaVersion: 1, rows: [{ widgets: [widget] }] }}
        scope="project"
      />
    </MetricsProvider>,
  );
  await settle(recorder);
  recorder.stop();
  return { container, sent: recorder.sent };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(TEST_NOW));
  seedMetrics();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('an annotation aggregate widget', () => {
  describe('when the store answers annotation aggregates', () => {
    beforeEach(() => serveCapabilities(annotationCapabilities));

    it('shows KPI figures and the share of true answers, compared with the previous window', async () => {
      const bodies = serveAnnotations(
        { rows: [{ measures: { count: 40, 'value.trueRate': 0.75 } }], truncated: false },
        { rows: [{ measures: { count: 20, 'value.trueRate': 0.5 } }], truncated: false },
      );
      const { container } = await renderWidget(kpis);
      const widget = within(find(container, '[data-widget-id="feedback"]'));

      expect(bodies).toHaveLength(2);
      expect(widget.getByText('Answers')).toBeDefined();
      expect(widget.getByText('40')).toBeDefined();
      expect(widget.getByText('75.0%')).toBeDefined();
      const text = find(container, '[data-widget-id="feedback"]').textContent;
      expect(text).toContain('+100% vs previous 24h (20)');
      expect(text).toContain('vs previous 24h (50.0%)');
    });

    it('lists a row per annotation field', async () => {
      serveAnnotations(
        {
          rows: [
            { dimensions: { key: 'accuracy' }, measures: { count: 12, 'value.avg': 0.8 } },
            { dimensions: { key: 'tone' }, measures: { count: 30, 'value.avg': 0.4 } },
          ],
          truncated: false,
        },
        { rows: [] },
      );
      const { container } = await renderWidget(table);
      const rows = within(find(container, '[data-widget-id="fields"]')).getAllByRole('row');
      const text = rows.map(r => r.textContent);

      expect(text.findIndex(t => t?.includes('tone'))).toBeLessThan(text.findIndex(t => t?.includes('accuracy')));
      expect(text.find(t => t?.includes('accuracy'))).toContain('12');
    });

    it("sends the page's filters as the trace predicate", async () => {
      const bodies = serveAnnotations({ rows: [], truncated: false }, { rows: [] });
      await renderWidget(table, [{ fieldId: 'environment', value: 'production' }]);

      expect(bodies).toHaveLength(1);
      expect(JSON.stringify(bodies[0]?.traceWhere)).toContain('production');
    });

    it('waits on a page filter annotations cannot apply, and sends nothing', async () => {
      const bodies = serveAnnotations({ rows: [], truncated: false }, { rows: [] });
      const { container } = await renderWidget(table, [{ fieldId: 'serviceName', value: 'checkout' }]);

      expect(bodies).toHaveLength(0);
      expect(container.querySelector('[data-widget-id="fields"]')?.textContent).toMatch(/service/i);
    });
  });

  describe('when the store has no annotation aggregates', () => {
    it('hides the widget and sends nothing', async () => {
      serveCapabilities(traceAggregateCapabilities);
      const bodies = serveAnnotations({ rows: [], truncated: false }, { rows: [] });
      const { container } = await renderWidget(kpis);

      expect(bodies).toHaveLength(0);
      expect(container.querySelector('[data-widget-id="feedback"]')?.textContent ?? '').toBe('');
    });
  });
});
