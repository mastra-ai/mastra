import type { AggregateSpansArgs, AggregateTracesArgs, DashboardQuery } from '@mastra/client-js';
import type { TraceAggregateInterval } from '@mastra/core/storage';
import {
  countTraceAggregateBuckets,
  TRACE_AGGREGATE_DEFAULT_LIMIT,
  TRACE_AGGREGATE_MAX_ROWS,
} from '@mastra/core/storage/trace-aggregate-limits';
import type { DashboardRequest } from '@mastra/react/hooks/dashboards';

/**
 * The most rows `/observability/annotations/aggregate` returns. A copy of core's
 * `ANNOTATION_AGGREGATE_MAX_LIMIT` (a test keeps them equal): older cores in the peer range don't export it.
 */
export const ANNOTATION_AGGREGATE_MAX_LIMIT = 1000;
import { AGGREGATE_PRIORITY } from '@mastra/react/hooks/metrics';
import type { AggregatePriority, MetricsQueryFilters } from '@mastra/react/hooks/metrics';
import { bucketPlan } from '../../metrics/lib/metrics-buckets';
import { previousWindow } from '../../metrics/lib/time-window';
import { toTraceAggregateTimeRange } from '../../metrics/lib/trace-aggregate';
import { intersectFilters } from './filters';

type Window = { start: Date; end: Date };
type Interval = '1h' | '1d';
// The transport (`sendRequest`, `useDashboardRequests`) lives in `@mastra/react/hooks/dashboards`.
export type {
  DashboardAnswer,
  DashboardRequest,
  DashboardRequestMethod,
  DashboardResult,
} from '@mastra/react/hooks/dashboards';

type TraceWhere = NonNullable<AggregateTracesArgs['where']>;
type SpanWhere = NonNullable<AggregateSpansArgs['where']>;

/** What the page adds to every widget's query: its frozen window and its filter bar. */
export type DashboardPageContext = {
  window: Window;
  /** The page's metrics and scores filters, `timestamp` included. */
  filters: MetricsQueryFilters['filters'];
  /** The filter bar as trace and span predicates, from the aggregate gates. */
  traceWhere?: TraceWhere;
  spanWhere?: SpanWhere;
};

/** How the widget kind sends a query. */
export type DashboardRequestOptions = {
  /** The bucket size, for a query that doesn't set its own. Unset sends the query as written. */
  interval?: Interval;
};

/** The widget's predicate and the page's, both required; the widget's comes first. */
function andTrace(widget: TraceWhere | undefined, page: TraceWhere | undefined): TraceWhere | undefined {
  return widget && page ? { op: 'and', args: [widget, page] } : (widget ?? page);
}

/** An annotation query's `traceWhere` may filter on annotations, which the trace predicate type doesn't model. */
type AnnotationTraceWhere = NonNullable<Extract<DashboardQuery, { source: 'annotationAggregate' }>['traceWhere']>;

function andAnnotationTrace(
  widget: AnnotationTraceWhere | undefined,
  page: TraceWhere | undefined,
): AnnotationTraceWhere | undefined {
  return widget && page ? { op: 'and', args: [widget, page] } : (widget ?? page);
}

function andSpan(widget: SpanWhere | undefined, page: SpanWhere | undefined): SpanWhere | undefined {
  return widget && page ? { op: 'and', args: [widget, page] } : (widget ?? page);
}

type ValuesQuery = Extract<DashboardQuery, { source: 'metrics' | 'scores' }>;

/**
 * A metrics or scores query's args, the page's filters intersected with its own, over `window`;
 * `unsatisfiable` when they contradict.
 */
function valuesArgs<Q extends ValuesQuery>(query: Q, page: DashboardPageContext, window: Window) {
  const { source: _source, id: _id, request, compare, filters, ...rest } = query;
  const combined = intersectFilters(page.filters, filters);
  return {
    unsatisfiable: combined === undefined ? (true as const) : undefined,
    args: {
      ...rest,
      filters: { ...(combined ?? page.filters), timestamp: window },
      // An aggregate compares in the same request; anything else sends a second one over `window`.
      comparePeriod: request === 'aggregate' && compare === 'previousWindow' ? ('previous_period' as const) : undefined,
    },
  };
}

/**
 * The query with the page's filter bar ANDed in, as `buildRequest` applies it, but without the time
 * window: trace and span predicates joined with `and`, metrics and scores filters intersected.
 * `'unsatisfiable'` when the filters contradict, so nothing can match.
 */
export function pageQuery(query: DashboardQuery, page: DashboardPageContext): DashboardQuery | 'unsatisfiable' {
  if (query.source === 'traceAggregate') {
    const where = andTrace(query.where, page.traceWhere);
    return where ? { ...query, where } : query;
  }
  if (query.source === 'spanAggregate') {
    const where = andSpan(query.where, page.spanWhere);
    return where ? { ...query, where } : query;
  }
  if (query.source === 'annotationAggregate') {
    const traceWhere = andAnnotationTrace(query.traceWhere, page.traceWhere);
    return traceWhere ? { ...query, traceWhere } : query;
  }
  const combined = intersectFilters(page.filters, query.filters);
  if (combined === undefined) return 'unsatisfiable';
  const { timestamp: _timestamp, ...filters } = combined;
  const { filters: _own, ...rest } = query;
  return Object.keys(filters).length > 0 ? { ...rest, filters } : rest;
}

/** A bucketed request's interval: its own, else the kind's, else the bar charts' for `window`. */
function bucketOf<I extends string>(own: I | undefined, interval: Interval | undefined, window: Window): I | Interval {
  return own ?? interval ?? bucketPlan(window.start, window.end).interval;
}

/**
 * The groups a bucketed trace or span query asks for: its own limit (the server's default when it sets
 * none), lowered so `limit × buckets` stays under the server's row cap (an hourly week fits 59 groups).
 * A set limit is lowered too: widgets written through MCP tools carry `limit: 100`, filled in from core's
 * read schema.
 */
function seriesLimit(limit: number | undefined, interval: TraceAggregateInterval | undefined, window: Window) {
  if (interval === undefined) return limit;
  const buckets = countTraceAggregateBuckets(window.start.getTime(), window.end.getTime(), interval);
  const fits = Math.max(1, Math.floor(TRACE_AGGREGATE_MAX_ROWS / buckets));
  return Math.min(limit ?? TRACE_AGGREGATE_DEFAULT_LIMIT, fits);
}

/**
 * The request a query sends over `window`, the page's filters ANDed with the widget's: trace and span
 * predicates are joined with `and`; metrics and scores filters intersect (`intersectFilters`), and a
 * contradiction marks the request unsatisfiable. A scores query without a scorer sends nothing: the
 * `scores` kind expands it per scorer first.
 */
export function buildRequest(
  query: DashboardQuery,
  page: DashboardPageContext,
  { interval }: DashboardRequestOptions,
  window: Window = page.window,
  priority?: AggregatePriority,
): DashboardRequest | undefined {
  if (query.source === 'traceAggregate') {
    const { source: _source, id: _id, compare: _compare, where, interval: own, limit, ...rest } = query;
    const bucket = own ?? interval;
    const capped = seriesLimit(limit, bucket, window);
    return {
      method: 'aggregateTraces',
      args: {
        timeRange: toTraceAggregateTimeRange(window),
        ...rest,
        interval: bucket,
        ...(capped !== undefined && { limit: capped }),
        where: andTrace(where, page.traceWhere),
      },
      priority,
    };
  }
  if (query.source === 'spanAggregate') {
    const { source: _source, id: _id, compare: _compare, where, interval: own, limit, ...rest } = query;
    const bucket = own ?? interval;
    const capped = seriesLimit(limit, bucket, window);
    return {
      method: 'aggregateSpans',
      args: {
        timeRange: toTraceAggregateTimeRange(window),
        ...rest,
        interval: bucket,
        ...(capped !== undefined && { limit: capped }),
        where: andSpan(where, page.spanWhere),
      },
      priority,
    };
  }
  if (query.source === 'annotationAggregate') {
    const { source: _source, id: _id, compare: _compare, traceWhere, interval: own, limit, ...rest } = query;
    const bucket = own ?? interval;
    const combined = andAnnotationTrace(traceWhere, page.traceWhere);
    return {
      method: 'aggregateAnnotations',
      args: {
        timeRange: toTraceAggregateTimeRange(window),
        ...rest,
        interval: bucket,
        // The limit counts rows, not groups: a bucketed query asks for every row the server returns.
        limit: bucket === undefined ? limit : ANNOTATION_AGGREGATE_MAX_LIMIT,
        ...(combined && { traceWhere: combined }),
      },
      priority,
    };
  }
  if (query.source === 'metrics') {
    switch (query.request) {
      case 'aggregate': {
        const { args, unsatisfiable } = valuesArgs(query, page, window);
        return { method: 'getMetricAggregate', args, unsatisfiable };
      }
      case 'breakdown': {
        const { args, unsatisfiable } = valuesArgs(query, page, window);
        return { method: 'getMetricBreakdown', args, unsatisfiable };
      }
      case 'timeSeries': {
        const { args, unsatisfiable } = valuesArgs(query, page, window);
        const bucketed = { ...args, interval: bucketOf(query.interval, interval, window) };
        return { method: 'getMetricTimeSeries', args: bucketed, unsatisfiable };
      }
      case 'percentiles': {
        const { args, unsatisfiable } = valuesArgs(query, page, window);
        const bucketed = { ...args, interval: bucketOf(query.interval, interval, window) };
        return { method: 'getMetricPercentiles', args: bucketed, unsatisfiable };
      }
    }
  }
  const { scorerId } = query;
  if (scorerId === undefined) return undefined;
  switch (query.request) {
    case 'aggregate': {
      const { args, unsatisfiable } = valuesArgs(query, page, window);
      return { method: 'getScoreAggregate', args: { ...args, scorerId }, unsatisfiable };
    }
    case 'breakdown': {
      const { args, unsatisfiable } = valuesArgs(query, page, window);
      return { method: 'getScoreBreakdown', args: { ...args, scorerId }, unsatisfiable };
    }
    case 'timeSeries': {
      const { args, unsatisfiable } = valuesArgs(query, page, window);
      const bucketed = { ...args, scorerId, interval: bucketOf(query.interval, interval, window) };
      return { method: 'getScoreTimeSeries', args: bucketed, unsatisfiable };
    }
    case 'percentiles': {
      const { args, unsatisfiable } = valuesArgs(query, page, window);
      const bucketed = { ...args, scorerId, interval: bucketOf(query.interval, interval, window) };
      return { method: 'getScorePercentiles', args: bucketed, unsatisfiable };
    }
  }
}

/** Whether a query asks for the previous window as a request of its own. */
export function sendsPreviousRequest(query: DashboardQuery) {
  if (query.compare !== 'previousWindow') return false;
  return !((query.source === 'metrics' || query.source === 'scores') && query.request === 'aggregate');
}

/** The previous window's request, sent last so the widget never waits on it. */
export function buildPreviousRequest(
  query: DashboardQuery,
  page: DashboardPageContext,
  options: DashboardRequestOptions,
): DashboardRequest | undefined {
  if (!sendsPreviousRequest(query)) return undefined;
  return buildRequest(query, page, options, previousWindow(page.window), AGGREGATE_PRIORITY.last);
}

const AGGREGATE_SOURCES = {
  traceAggregate: 'trace',
  spanAggregate: 'span',
  annotationAggregate: 'annotation',
} as const;

/** Which aggregate gate a query needs; `undefined` for metrics and scores, which answer every filter. */
export const aggregateSource = (query: DashboardQuery) =>
  query.source in AGGREGATE_SOURCES ? AGGREGATE_SOURCES[query.source as keyof typeof AGGREGATE_SOURCES] : undefined;

/** A query answered as aggregate rows: trace, span and annotation aggregates. */
export type RowsQuery = Extract<DashboardQuery, { source: keyof typeof AGGREGATE_SOURCES }>;
export const isRowsQuery = (query: DashboardQuery): query is RowsQuery => aggregateSource(query) !== undefined;
