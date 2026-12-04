import type { MetricsBreakdownData } from '@mastra/react/hooks/metrics';
import type { DrilldownScope } from '../../drilldown';
import { BREAKDOWN_DEFAULT_SORT } from '../../hooks/use-breakdown-table-state';
import type { BreakdownTableState } from '../../hooks/use-breakdown-table-state';
import { useMetricsScope } from '../../hooks/use-metrics-scope';
import {
  BREAKDOWN_GROUP_LIMIT,
  breakdownGroupBy,
  buildBreakdownRows,
  hasUsage,
  isEntityTab,
  previousFigures,
  threadResources,
} from '../../lib/breakdown';
import type { BreakdownRow, BreakdownTab, PreviousFigures } from '../../lib/breakdown';
import { drilldownFor, tableRows } from '../../lib/breakdown-table';
import { formatCount } from '../../lib/chart-format';
import { ChartArea } from '../chart-area';
import { BREAKDOWN_NAME_HEADER, breakdownColumns } from './breakdown-columns';
import { MetricsTable } from '@/ds/components/MetricsTable';
import type { MetricsTableProps } from '@/ds/components/MetricsTable';
import { Txt } from '@/ds/components/Txt';

const PAGE_SIZE = 10;

const EMPTY: Record<BreakdownTab, string> = {
  projects: 'No traces in this range.',
  agents: 'No agent runs in this range.',
  workflows: 'No workflow runs in this range.',
  tools: 'No tool calls in this range.',
  models: 'No model usage in this range.',
  threads: 'No traces with a thread in this range.',
  environments: 'No traces in this range.',
};

/** What the tab's table shows loaded or loading: its tab, its sort and page (`useBreakdownTableState`), and the window % Change compares. */
export type BreakdownTableStateProps = Pick<
  BreakdownTableState,
  'sort' | 'metric' | 'onSortChange' | 'page' | 'onPageChange'
> & {
  tab: BreakdownTab;
  /** The page spans several projects: rows carry their project. */
  byProject: boolean;
  /** The window the rows cover. */
  window: { start: Date; end: Date };
};

/** One tab's sortable table, with % Change against the previous window; a row opens its traces. */
export type BreakdownTableProps = BreakdownTableStateProps & {
  /** The tab's answers, from `useMetricsBreakdownSpans`, `useMetricsBreakdownTraces` or `useMetricsBreakdownModels`. */
  data: MetricsBreakdownData;
  /**
   * Called with the clicked row as a drilldown scope: `span` for an agent, workflow or tool (its
   * runs, nested ones included), `projectId` for a project, `environment` for an environment.
   * Rows of an organization-wide page also carry their `projectId`.
   */
  onRowClick?: (scope: DrilldownScope) => void;
};

/**
 * The tab's table once its answers have loaded, in `BreakdownFrame`. While they load, the host puts
 * `BreakdownTableSkeleton` in the frame instead; on failure, a `ChartCardError` with Retry; while a new
 * scope loads over them, it wraps the frame in `CardUpdating`.
 */
export function BreakdownTable({ data, onRowClick, ...state }: BreakdownTableProps) {
  const { projectLabel } = useMetricsScope();
  const { tab, byProject } = state;
  const groupBy = breakdownGroupBy(tab, byProject);
  const truncated = data.aggregate?.truncated === true;
  const built = buildBreakdownRows({
    tab,
    groupBy,
    aggregateRows: data.aggregate?.rows,
    usageGroups: data.usage?.groups,
    spanGroups: data.spans?.groups,
    // The resource is a nicety: the table doesn't wait for it, and shows a dash without it.
    resources: data.resources ? threadResources(data.resources.rows) : undefined,
  });
  // The previous window never holds the table up: until it answers, or if it fails, Change shows a dash.
  const previous = data.previous
    ? previousFigures({
        tab,
        groupBy,
        aggregateRows: data.previous.aggregate?.rows,
        usageGroups: data.previous.usage?.groups,
        spanGroups: data.previous.spans?.groups,
      })
    : undefined;
  const rows = tableRows({ tab, built, previous, truncated, groupBy, usage: hasUsage(tab) });
  const limit = isEntityTab(tab) ? BREAKDOWN_GROUP_LIMIT.span : BREAKDOWN_GROUP_LIMIT.trace;

  return (
    <ChartArea>
      <MetricsTable<BreakdownRow>
        key={tab}
        {...tableProps(state, previous, projectLabel)}
        rows={rows}
        onRowClick={onRowClick && (row => onRowClick(drilldownFor(tab, row)))}
      />
      {truncated && (
        <Txt variant="caption" tone="muted" className="pt-2">
          Showing the {formatCount(limit)} busiest; sorting covers only these.
        </Txt>
      )}
    </ChartArea>
  );
}

/** The tab's table while the host loads its answers: skeleton rows under the real header. */
export function BreakdownTableSkeleton(state: BreakdownTableStateProps) {
  const { projectLabel } = useMetricsScope();
  return (
    <ChartArea>
      <MetricsTable key={state.tab} {...tableProps(state, undefined, projectLabel)} rows={[]} isLoading />
    </ChartArea>
  );
}

/** The table's props in every state but failure: its columns, sort and page. */
function tableProps(
  { tab, byProject, window, sort, metric, onSortChange, page, onPageChange }: BreakdownTableStateProps,
  previous: Map<string, PreviousFigures> | undefined,
  projectLabel: ((projectId: string) => string) | undefined,
): Omit<MetricsTableProps<BreakdownRow>, 'rows' | 'onRowClick' | 'isLoading'> {
  return {
    'aria-label': `${BREAKDOWN_NAME_HEADER[tab]} breakdown`,
    columns: breakdownColumns({ tab, byProject, window, metric, previous, projectLabel }),
    getRowKey: (row: BreakdownRow) => row.key,
    sort,
    defaultSort: BREAKDOWN_DEFAULT_SORT,
    onSortChange,
    pageSize: PAGE_SIZE,
    page,
    onPageChange,
    empty: EMPTY[tab],
  };
}
