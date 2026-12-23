import type { TraceUsageSummary } from '../../trace-list-columns';
import { sumTokens } from './traces-list-helpers';
import { useTracesListRows } from './traces-list-rows-context';
import type { TracesListViewTrace } from './traces-list-types';
import { DataList } from '@/ds/components/DataList';
import { formatCompactNumber, formatCost } from '@/lib/cost';

export type TracesListUsageMetric = 'inputTokens' | 'outputTokens' | 'totalTokens' | 'estimatedCost';

function formatUsage(usage: TraceUsageSummary | undefined, metric: TracesListUsageMetric): string | undefined {
  if (metric === 'estimatedCost') {
    return usage?.estimatedCost === undefined ? undefined : formatCost(usage.estimatedCost, usage.costUnit);
  }
  const value = metric === 'totalTokens' ? sumTokens(usage) : usage?.[metric];
  return value === undefined ? undefined : formatCompactNumber(value);
}

/** A row's token or cost total, from the rows' `usage`; empty until it loads. */
export function TracesListUsageCell({ row, metric }: { row: TracesListViewTrace; metric: TracesListUsageMetric }) {
  const { usage } = useTracesListRows();
  return <DataList.NumberCell>{formatUsage(usage?.get(row.traceId), metric)}</DataList.NumberCell>;
}
