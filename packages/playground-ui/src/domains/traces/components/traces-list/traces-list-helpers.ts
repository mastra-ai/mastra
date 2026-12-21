import type { TraceCustomColumn, TraceUsageSummary } from '../../trace-list-columns';
import type { TracesListSortField, TracesListViewTrace } from './traces-list-types';

/** Distinct values offered in a custom column's "filter by value" header menu. */
const MAX_FILTER_VALUES = 20;

export const DEFAULT_SORTABLE_FIELDS: readonly TracesListSortField[] = ['startedAt'];

export function customColumnValue(trace: TracesListViewTrace, field: TraceCustomColumn): string | null | undefined {
  return trace[field];
}

export function distinctCustomColumnValues(traces: TracesListViewTrace[], field: TraceCustomColumn): string[] {
  const values = new Set<string>();
  for (const trace of traces) {
    const value = trace[field];
    if (typeof value === 'string' && value) values.add(value);
    if (values.size >= MAX_FILTER_VALUES) break;
  }
  return [...values];
}

export function sumTokens(usage: TraceUsageSummary | undefined): number | undefined {
  if (usage?.inputTokens === undefined && usage?.outputTokens === undefined) return undefined;
  return (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
}

type FailedTrace = TracesListViewTrace & { spanId: string; errorPreview: string };

/** A failed row whose error preview can open the full error from its span. */
export function isFailedTrace(trace: TracesListViewTrace): trace is FailedTrace {
  return trace.status === 'error' && !!trace.errorPreview && !!trace.spanId;
}
