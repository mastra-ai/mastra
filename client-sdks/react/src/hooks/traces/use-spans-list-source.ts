import { useMemo } from 'react';
import { useMastraClient } from '../../mastra-client-context';
import { OBSERVABILITY_LIST_HEAD_LIMIT, observabilityListQueryOptions } from '../observability/list-polling';
import { mergeHeadRows } from '../observability/merge-head-rows';
import { useListAnchor, useListHeadPoll, windowEndingAt } from '../observability/use-list-head-poll';
import { useQuerySpans } from './use-query-spans';
import type { SpanQueryArgs, SpanRow } from './use-query-spans';

export type UseSpansListSourceArgs = {
  query: SpanQueryArgs;
  /** The window ends at "now" (a preset rather than a custom range): only then can new spans show up. */
  rolling: boolean;
  /** The user picked the start (a custom range with no end): polls and reloads keep it rather than sliding it. */
  fixedStart?: boolean;
  /** Polls for spans that ended since the list loaded. Defaults to true. */
  autoRefetch?: boolean;
  limit?: number;
  enabled?: boolean;
};

export const spanRowId = (span: SpanRow) => `${span.traceId}:${span.spanId}`;

const isSortable = (value: unknown): value is string | number => typeof value === 'string' || typeof value === 'number';

/** Ascending order of two present sort values: numbers numerically, anything else (ISO dates, names) as text. */
function compareSortValues(left: string | number, right: string | number): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  const leftText = String(left);
  const rightText = String(right);
  if (leftText < rightText) return -1;
  if (leftText > rightText) return 1;
  return 0;
}

/** The list's own order: the requested field, then trace and span ids ascending, like the server's keyset. */
function compareSpans(orderBy: SpanQueryArgs['orderBy']) {
  const { field = 'startedAt', direction = 'desc' } = orderBy?.[0] ?? {};
  const sign = direction === 'asc' ? 1 : -1;
  return (a: SpanRow, b: SpanRow) => {
    const left: unknown = Reflect.get(a, field);
    const right: unknown = Reflect.get(b, field);
    if (left !== right) {
      // Empty values sort last in both directions.
      if (!isSortable(left)) return 1;
      if (!isSortable(right)) return -1;
      const order = compareSortValues(left, right);
      if (order !== 0) return sign * order;
    }
    return a.traceId.localeCompare(b.traceId) || a.spanId.localeCompare(b.spanId);
  };
}

/**
 * The spans list, kept live: the infinite query loads pages as the user scrolls, and while the window
 * is rolling a head poll brings the spans that ended since then into the rendered rows.
 */
export function useSpansListSource({
  query,
  rolling,
  fixedStart = false,
  autoRefetch = true,
  limit,
  enabled = true,
}: UseSpansListSourceArgs) {
  const client = useMastraClient();
  const { anchorWindow, reanchor } = useListAnchor(query, fixedStart);

  const listQuery = useMemo<SpanQueryArgs>(
    () => (anchorWindow ? { ...query, timeRange: { ...query.timeRange, ...anchorWindow } } : query),
    [query, anchorWindow],
  );
  const list = useQuerySpans({ query: listQuery, limit, enabled, queryOptions: observabilityListQueryOptions });

  const { headRows } = useListHeadPoll<SpanRow>({
    queryKey: ['spans', query],
    fetchHead: async to => {
      // The server filters spans on startedAt in [from, to), whatever their endedAt, so a long-running
      // span is caught once it ends if it started inside the polled window. A preset window slides with
      // each poll, so a span that ran longer than the whole window is missed: the price of staying under
      // the server's cap on the window length.
      const result = await client.querySpans({
        ...query,
        timeRange: { ...query.timeRange, ...windowEndingAt(query.timeRange, to, fixedStart) },
        orderBy: [{ field: 'endedAt', direction: 'desc' }],
        page: { limit: OBSERVABILITY_LIST_HEAD_LIMIT },
      });
      return result.spans;
    },
    getId: spanRowId,
    getEndedAt: span => span.endedAt,
    since: Date.parse(listQuery.timeRange.to),
    enabled: enabled && rolling && autoRefetch && list.spans !== undefined && !list.isFetching && !list.isError,
    onOverflow: () => reanchor(query.timeRange),
  });

  const { orderBy } = query;
  const listSpans = list.spans;
  const spans = useMemo(
    () =>
      listSpans &&
      mergeHeadRows(listSpans, headRows, {
        getId: spanRowId,
        compare: compareSpans(orderBy),
        hasNextPage: list.hasNextPage,
      }),
    [listSpans, headRows, orderBy, list.hasNextPage],
  );

  return { ...list, spans };
}
