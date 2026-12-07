import {
  useMetricsBreakdownModels,
  useMetricsBreakdownSpans,
  useMetricsBreakdownTraces,
} from '@mastra/react/hooks/metrics';
import type { MetricsBreakdown } from '@mastra/react/hooks/metrics';
import { BreakdownFrame, BreakdownTable, BreakdownTableSkeleton } from '../../../../components/breakdown-card';
import type { BreakdownFrameProps, BreakdownTableStateProps } from '../../../../components/breakdown-card';
import { CardUpdating } from '../../../../components/card-updating';
import { ChartCardError } from '../../../../components/chart-card-error';
import type { DrilldownScope } from '../../../../drilldown';
import { useBreakdownTableState } from '../../../../hooks/use-breakdown-table-state';
import { useMetricsFilters } from '../../../../hooks/use-metrics-filters';
import type { SpanAggregateScope, TraceAggregateScope } from '../../../../lib/aggregate-gates';
import type { BreakdownEntityTab, BreakdownTraceTabName } from '../../../../lib/breakdown';
import {
  breakdownModelsRequests,
  breakdownSpansRequests,
  breakdownTracesRequests,
} from '../../../../lib/breakdown-requests';

type TabProps = Omit<BreakdownFrameProps, 'tab'> & {
  byProject: boolean;
  onRowClick?: (scope: DrilldownScope) => void;
};

/** Agents, workflows or tools from span aggregates, nested runs included. Key it by tab. */
export function BreakdownSpansTab({
  tab,
  scope,
  ...props
}: TabProps & { tab: BreakdownEntityTab; scope: SpanAggregateScope }) {
  const requests = breakdownSpansRequests(tab, scope, props.byProject);
  const breakdown = useMetricsBreakdownSpans(useMetricsFilters(), requests);
  return <BreakdownTabState {...props} tab={tab} window={scope.window} breakdown={breakdown} />;
}

/** Projects, environments or threads from trace aggregates. Key it by tab. */
export function BreakdownTracesTab({
  tab,
  scope,
  ...props
}: TabProps & { tab: BreakdownTraceTabName; scope: TraceAggregateScope }) {
  const requests = breakdownTracesRequests(tab, scope, props.byProject);
  const breakdown = useMetricsBreakdownTraces(useMetricsFilters(), requests);
  return <BreakdownTabState {...props} tab={tab} window={scope.window} breakdown={breakdown} />;
}

/** Spans, tokens and spend per model. Metrics only: model isn't a span aggregate dimension. */
export function BreakdownModelsTab(props: TabProps) {
  const filters = useMetricsFilters();
  const breakdown = useMetricsBreakdownModels(filters, breakdownModelsRequests(filters.timestamp, props.byProject));
  return <BreakdownTabState {...props} tab="models" window={filters.timestamp} breakdown={breakdown} />;
}

type TabStateProps = TabProps &
  Pick<BreakdownFrameProps, 'tab'> & {
    window: { start: Date; end: Date };
    breakdown: MetricsBreakdown;
  };

/**
 * The one frame in every state of the tab, so its tab menu stays open while the tab loads. The table's
 * sort and page live here, so they survive the swaps between its table and skeleton.
 */
function BreakdownTabState({ breakdown, onRowClick, tab, tabs, onTabChange, byProject, window }: TabStateProps) {
  const table = { tab, byProject, window, ...useBreakdownTableState() };
  return (
    <CardUpdating updating={breakdown.isUpdating}>
      <BreakdownFrame tab={tab} tabs={tabs} onTabChange={onTabChange}>
        <BreakdownTabBody breakdown={breakdown} table={table} onRowClick={onRowClick} />
      </BreakdownFrame>
    </CardUpdating>
  );
}

/** The tab's table, skeleton or error. */
function BreakdownTabBody({
  breakdown,
  table,
  onRowClick,
}: Pick<TabStateProps, 'breakdown' | 'onRowClick'> & { table: BreakdownTableStateProps }) {
  if (breakdown.error) return <ChartCardError onRetry={breakdown.retry} />;
  // `data` is only missing while the tab loads.
  if (!breakdown.data) return <BreakdownTableSkeleton {...table} />;
  return <BreakdownTable {...table} data={breakdown.data} onRowClick={onRowClick} />;
}
