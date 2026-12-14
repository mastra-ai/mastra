import { useState } from 'react';
import type { ChangeMetric } from '../lib/breakdown';
import { isChangeMetric } from '../lib/breakdown-table';
import type { MetricsTableSort } from '@/ds/components/MetricsTable';

/** Busiest first; where a third click on a column's header returns to. */
export const BREAKDOWN_DEFAULT_SORT: MetricsTableSort = { column: 'count', direction: 'desc' };

/** What a breakdown table keeps while its tab is open: the sort, the metric % Change compares, and the page. */
export type BreakdownTableState = {
  sort: MetricsTableSort;
  /** The figure % Change compares: the last change-capable column sorted on. */
  metric: ChangeMetric;
  onSortChange: (sort: MetricsTableSort | undefined) => void;
  page: number;
  onPageChange: (page: number) => void;
};

/**
 * The table's sort, % Change metric and page, held by the host above the table's loading, error
 * and loaded parts, so they survive the swaps between them. Call it once per open tab (key the
 * component by tab): a new tab starts busiest first.
 */
export function useBreakdownTableState(): BreakdownTableState {
  const [sort, setSort] = useState<MetricsTableSort>(BREAKDOWN_DEFAULT_SORT);
  const [metric, setMetric] = useState<ChangeMetric>('count');
  const [page, setPage] = useState(0);
  return {
    sort,
    metric,
    onSortChange: (next = BREAKDOWN_DEFAULT_SORT) => {
      setSort(next);
      if (isChangeMetric(next.column)) setMetric(next.column);
    },
    page,
    onPageChange: setPage,
  };
}
