import type { ReactNode } from 'react';
import { CardUpdating } from '../../../metrics/components/card-updating';
import { ChartArea } from '../../../metrics/components/chart-area';
import { ChartCard } from '../../../metrics/components/chart-card';
import { ChartCardError } from '../../../metrics/components/chart-card-error';
import { BUCKET_AXIS } from '../../../metrics/lib/chart-axis';
import { CHART_COLORS } from '../../../metrics/lib/chart-colors';
import { bucketPlan, intervalHours } from '../../../metrics/lib/metrics-buckets';
import { PendingChartCard } from '../../components/widget-chrome';
import { ExpandAction } from '../../components/widget-controls';
import { viewName, viewTitle } from '../../hooks/use-widget-views';
import { alertAction, pendingHeading, withAction } from '../../lib/alert-actions';
import type { ViewHeading } from '../../lib/chrome';
import type { OnDashboardRangeSelect } from '../../lib/definition';
import { FORMATTERS } from '../../lib/format';
import { rangeSelect } from '../../lib/range-select';
import type { DashboardPageContext, DashboardResult } from '../../lib/requests';
import { scorersOf, shapeScores } from '../../lib/scores';
import type { ResolvedView, WidgetKindProps } from '../../widget-kind';
import type { ScoresOptions } from './options';
import type { MetricsLineChartSeries } from '@/ds/components/MetricsLineChart';
import { MetricsLineChart } from '@/ds/components/MetricsLineChart';

/** Scores aren't problems, so no warm hues; past five scorers the colors repeat. */
const SCORER_COLORS = [
  CHART_COLORS.green,
  CHART_COLORS.sky,
  CHART_COLORS.violet,
  CHART_COLORS.teal,
  CHART_COLORS.indigo,
];

export function ScoresWidget({
  widget,
  views,
  gate,
  discovered,
  results,
  onRetry,
  sessionExpired,
  expand,
  dragHandle,
  onTitleChange,
  actions,
  alert,
  onRangeSelect,
}: WidgetKindProps<ScoresOptions>) {
  const [view] = views;
  // Scores show their first view only, so the title is plain; with somewhere to expand to, an action links there.
  const title = viewTitle(widget, [view], 0, () => {}, expand);
  const name = viewName(title, [view], 0);
  const expandHref = expand?.href(widget);
  const heading = withAction(
    { ...title, dragHandle, onTitleChange, actions },
    expand && expandHref && <ExpandAction title={title.title} href={expandHref} LinkComponent={expand.LinkComponent} />,
  );
  // The card, and the host's actions, stay while the view waits, so e.g. a pinned widget can still be unpinned.
  if (gate.status === 'pending')
    return (
      <PendingChartCard gate={gate.gate} heading={pendingHeading(heading, gate.gate, alert, widget, view, name)} />
    );
  return (
    <ScoresView
      heading={withAction(
        heading,
        // The scorers' means over the range: what the card's lines average to.
        alertAction(
          alert,
          widget,
          view,
          {
            page: gate.page,
            values: [
              { label: view.label?.trim() || widget.title?.trim() || 'Scores', value: { query: view.options.average } },
            ],
          },
          name,
        ),
      )}
      view={view}
      page={gate.page}
      discovered={discovered}
      results={results}
      onRetry={onRetry}
      sessionExpired={sessionExpired}
      onRangeSelect={onRangeSelect}
    />
  );
}

function ScoresView({
  heading,
  view,
  page,
  discovered,
  results,
  onRetry,
  sessionExpired,
  onRangeSelect,
}: {
  heading: ViewHeading;
  view: ResolvedView<ScoresOptions>;
  page: DashboardPageContext;
  onRangeSelect?: OnDashboardRangeSelect;
  discovered: (DashboardResult | undefined)[];
  results: (DashboardResult | undefined)[];
  onRetry: () => void;
  sessionExpired?: ReactNode;
}) {
  const { options } = view;
  const { interval } = bucketPlan(page.window.start, page.window.end);
  const stepHours = intervalHours(interval);
  const scorers = scorersOf(view.queries, discovered[0]?.data);
  // One answer per scorer in each list, in `scorers`' order.
  const means = results.slice(0, scorers.length);
  const points = results.slice(scorers.length, scorers.length * 2);

  const all = [...discovered, ...results].filter(r => r !== undefined);
  const failed = all.filter(r => r.isError);
  if (failed.length > 0) {
    // The loaded card's tree, so the card (and its drag handle) stays mounted when a retry lands.
    return (
      <CardUpdating updating={false}>
        <ChartCard {...heading}>
          <ChartCardError error={failed[0]?.error} onRetry={onRetry} sessionExpired={sessionExpired} />
        </ChartCard>
      </CardUpdating>
    );
  }

  const isLoading = all.some(r => r.isLoading);
  const { buckets, lines } = shapeScores(
    isLoading ? [] : scorers,
    means.map(r => r?.data),
    points.map(r => r?.data),
    page.window,
    stepHours,
  );
  const series: MetricsLineChartSeries[] = lines.map(({ scorerId, name }, i) => ({
    dataKey: scorerId,
    label: name,
    color: SCORER_COLORS[i % SCORER_COLORS.length] ?? CHART_COLORS.neutral,
  }));

  return (
    <CardUpdating updating={all.some(r => r.isRefetching)}>
      <ChartCard {...heading}>
        <ChartArea isEmpty={!isLoading && lines.length === 0}>
          <MetricsLineChart
            lineStyle="thin"
            data={isLoading ? [] : buckets}
            series={series}
            height="fill"
            yDomain={[0, 1]}
            valueFormatter={FORMATTERS.score.value}
            axisFormatter={FORMATTERS.score.axis}
            isLoading={isLoading}
            onZoom={rangeSelect(onRangeSelect, buckets, stepHours, page.window)}
            {...BUCKET_AXIS}
          />
        </ChartArea>
      </ChartCard>
    </CardUpdating>
  );
}
