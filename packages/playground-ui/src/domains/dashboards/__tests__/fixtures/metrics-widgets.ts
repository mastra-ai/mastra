import type { DashboardWidget } from '@mastra/client-js';
import { METRICS_DASHBOARD } from '../../metrics-dashboard';

const kpis = METRICS_DASHBOARD.rows.flatMap(row => row.widgets).find(widget => widget.id === 'kpis');
if (!kpis) throw new Error('METRICS_DASHBOARD has no kpis widget');

/** The Metrics page's KPI group, for tests that render it on its own. */
export const kpisWidget: DashboardWidget = kpis;

/**
 * A widget for a Metrics card that isn't on the Metrics page, so `METRICS_DASHBOARD` doesn't carry
 * it. The equality tests render it next to its card.
 */
export const scoresWidget: DashboardWidget = {
  id: 'scores',
  span: 12,
  kind: 'scores',
  title: 'Scores',
  description: 'Average scorer result, 0 to 1.',
  views: [
    {
      queries: [
        { id: 'average', source: 'scores', request: 'aggregate', aggregation: 'avg' },
        { id: 'series', source: 'scores', request: 'timeSeries', aggregation: 'avg' },
      ],
      options: { average: 'average', series: 'series' },
    },
  ],
};
