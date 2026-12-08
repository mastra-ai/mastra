import { CardUpdating } from '../../../metrics/components/card-updating';
import { ChartArea } from '../../../metrics/components/chart-area';
import { ChartCard, ChartCardTotalSkeleton } from '../../../metrics/components/chart-card';
import { ChartCardError } from '../../../metrics/components/chart-card-error';
import { BUCKET_AXIS, EDGE_BUCKET_AXIS } from '../../../metrics/lib/chart-axis';
import { formatCount } from '../../../metrics/lib/chart-format';
import { bucketWindow } from '../../../metrics/lib/metrics-buckets';
import { PendingChartCard } from '../../components/widget-chrome';
import { DrilldownAction, ExpandAction } from '../../components/widget-controls';
import { hasDrilldownAction, useDrilldown, viewMenu } from '../../hooks/use-widget-views';
import { alertAction, pendingHeading, withAction } from '../../lib/alert-actions';
import type { ViewHeading } from '../../lib/chrome';
import { chartColor, FORMATTERS } from '../../lib/format';
import type { DashboardPageContext } from '../../lib/requests';
import { shapeTimeseries, timeseriesAlertValues } from '../../lib/timeseries';
import type { TimeseriesOptions } from '../../lib/timeseries';
import { answersById } from '../../lib/values';
import type { ResolvedView, WidgetKindProps } from '../../widget-kind';
import { truncatedLimit } from './timeseries-plan';
import { MetricsCard } from '@/ds/components/MetricsCard';
import { MetricsLineChart, MetricsLineChartLegend } from '@/ds/components/MetricsLineChart';
import type { MetricsLineChartSeries } from '@/ds/components/MetricsLineChart';
import { MetricsStackedBarChart } from '@/ds/components/MetricsStackedBarChart';
import { Txt } from '@/ds/components/Txt';

type Props = WidgetKindProps<TimeseriesOptions>;
type ViewProps = Props & {
  view: ResolvedView<TimeseriesOptions>;
  heading: ViewHeading;
  /** What the card calls the view, naming its alert. */
  name: string;
  page: DashboardPageContext;
};

export function TimeseriesWidget(props: Props) {
  const { gate, state, onStateChange } = props;
  const menu = viewMenu(
    props.widget,
    props.views,
    state.view ?? 0,
    i => onStateChange({ ...state, view: i }),
    props.expand,
  );
  const { view, name } = menu;
  const { expand } = props;
  const expandHref = expand?.href(props.widget);
  const heading = withAction(
    {
      ...menu.heading,
      dragHandle: props.dragHandle,
      onTitleChange: props.onTitleChange,
      actions: props.actions,
    },
    expand && expandHref && (
      <ExpandAction title={menu.heading.title} href={expandHref} LinkComponent={expand.LinkComponent} />
    ),
  );
  if (gate.status === 'pending')
    return (
      <PendingChartCard
        gate={gate.gate}
        heading={pendingHeading(heading, gate.gate, props.alert, props.widget, view, name)}
      />
    );
  return <TimeseriesView {...props} view={view} heading={heading} name={name} page={gate.page} />;
}

/** Says a chart draws only the groups its read kept, as a table's note does. */
function TruncationNote({ kept }: { kept: number }) {
  return (
    <Txt variant="caption" tone="muted" className="mt-2 shrink-0">
      Showing the top {formatCount(kept)}; the rest aren't drawn.
    </Txt>
  );
}

function TimeseriesView({
  widget,
  view,
  heading: own,
  name,
  page,
  onDrilldown,
  alert,
  results,
  onRetry,
  sessionExpired,
}: ViewProps) {
  // Drilldown, then the alert, then the expand link and the host's actions.
  const heading = withAction(
    own,
    alertAction(alert, widget, view, { page, values: timeseriesAlertValues(view.options) }, name),
  );
  const { options } = view;
  const sent = results.filter(r => r !== undefined);
  const onClick = useDrilldown(widget, view, onDrilldown);

  const isLoading = sent.some(r => r.isLoading);
  const shaped = shapeTimeseries({
    options,
    responses: answersById(
      view.queries,
      results.map(r => r?.data),
    ),
    queries: view.queries,
    window: page.window,
  });
  const format = FORMATTERS[options.format];
  const lines: MetricsLineChartSeries[] = shaped.series.map(s => ({
    dataKey: s.dataKey,
    label: s.label,
    color: chartColor(s.color),
    emphasis: s.emphasis,
  }));
  // Series with a range total each show theirs, marked like their line: they count different things.
  const rangeTotals = shaped.series.flatMap(s =>
    s.rangeTotal === undefined
      ? []
      : [{ label: s.label, value: format.value(s.rangeTotal), color: chartColor(s.color) }],
  );
  const withRangeTotals = options.series.some(s => s.rangeTotal !== undefined);
  const failed = sent.filter(r => r.isError);

  const layout = {
    ...heading,
    actions: hasDrilldownAction(widget, view, onDrilldown) ? (
      <>
        <DrilldownAction widget={widget} view={view} onDrilldown={onDrilldown} />
        {heading.actions}
      </>
    ) : (
      heading.actions
    ),
    // The view tabs on the left, the legend on the right: one row, so the plot starts where its neighbours' do.
    toolbar: (heading.toolbar || lines.length > 0) && (
      <MetricsCard.Toolbar>
        {heading.toolbar}
        {lines.length > 0 && <MetricsLineChartLegend series={lines} />}
      </MetricsCard.Toolbar>
    ),
  };

  if (failed.length) {
    // The loaded card's tree, so the card (and its drag handle) stays mounted when a retry lands.
    return (
      <CardUpdating updating={false}>
        <ChartCard {...layout}>
          <ChartCardError error={failed[0]?.error} onRetry={onRetry} sessionExpired={sessionExpired} />
        </ChartCard>
      </CardUpdating>
    );
  }

  const totalFormat = FORMATTERS[options.total?.format ?? options.format];
  // Range totals per series; with no series in the range, one plain 0. Else the view's own total: an
  // empty range totals 0, a peak included, like the cards around it.
  const rangeTotal = rangeTotals.length ? rangeTotals : format.value(0);
  const total = withRangeTotals ? rangeTotal : options.total && totalFormat.value(shaped.total ?? 0);

  const chart = {
    data: shaped.data,
    series: lines,
    height: 'fill' as const,
    xLabels: options.xLabels,
    showLegend: false,
    valueFormatter: format.value,
    axisFormatter: options.axis === false ? undefined : format.axis,
    onBucketClick:
      onClick &&
      ((row: Record<string, unknown>) => onClick({ window: bucketWindow(Number(row.ts), shaped.stepHours) })),
    isLoading,
    ...(options.xLabels ? EDGE_BUCKET_AXIS : BUCKET_AXIS),
  };
  const yDomain = shaped.flat && options.flatYDomain ? options.flatYDomain : options.yDomain;
  const kept = isLoading ? undefined : truncatedLimit(view, page, results);

  const body = (
    <>
      <ChartArea isEmpty={!isLoading && shaped.empty}>
        {options.chart === 'stackedBar' ? (
          <MetricsStackedBarChart {...chart} />
        ) : (
          <MetricsLineChart {...chart} yDomain={yDomain} lineStyle="thin" />
        )}
      </ChartArea>
      {kept !== undefined && <TruncationNote kept={kept} />}
    </>
  );
  // A card with a total shows a skeleton in its place while it loads; the card stays, drag handle and all.
  const shownTotal = isLoading && total !== undefined ? <ChartCardTotalSkeleton /> : total;
  return (
    <CardUpdating updating={sent.some(r => r.isRefetching)}>
      <ChartCard {...layout} total={shownTotal}>
        {body}
      </ChartCard>
    </CardUpdating>
  );
}
