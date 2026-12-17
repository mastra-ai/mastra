import type { AggregateSpansArgs, AggregateTracesArgs, GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { MetricsQueryFilters } from '@mastra/react/hooks/metrics';
import { buildSpanAggregateWhere } from './span-aggregate';
import { buildTraceAggregateWhere, toTraceAggregateTimeRange, traceAggregateInterval } from './trace-aggregate';

/** What every trace card's request shares: the page's frozen window and filters. */
export type TraceAggregateScope = Pick<AggregateTracesArgs, 'timeRange' | 'where'> & {
  interval: NonNullable<AggregateTracesArgs['interval']>;
  window: { start: Date; end: Date };
};

/** What every span card's request shares: the page's frozen window and filters. */
export type SpanAggregateScope = Pick<AggregateSpansArgs, 'timeRange' | 'where'> & {
  interval: NonNullable<AggregateSpansArgs['interval']>;
  window: { start: Date; end: Date };
};

/** Whether an aggregate card can render once the store's capabilities are known, and its request scope when it can. */
export type AggregateGate<Scope> =
  /** The server can't answer the card (an older server, a missing capability, or capabilities that failed to load): hide it. */
  | { status: 'unavailable' }
  /** A page filter has no equivalent on this backend, so the card's numbers would ignore it. */
  | { status: 'unsupported-filter'; unsupportedFields: string[] }
  | { status: 'ready'; scope: Scope };

export type TraceAggregateGate = AggregateGate<TraceAggregateScope>;
export type SpanAggregateGate = AggregateGate<SpanAggregateScope>;

type PageFilters = Pick<MetricsQueryFilters, 'timestamp' | 'dimensionalFilter'>;

/**
 * Whether a trace-aggregate card can render with the store's `capabilities` (`undefined` when they
 * failed to load), and the request scope when it can. The host renders the card's loading state while
 * the capabilities load. Cards grouping or filtering on the root span's `spanType` also need
 * `traceQueryRootSpanFields`.
 */
export function traceAggregateGate(
  capabilities: GetObservabilityCapabilitiesResponse | undefined,
  { timestamp, dimensionalFilter }: PageFilters,
  { requiresRootSpanFields = false }: { requiresRootSpanFields?: boolean } = {},
): TraceAggregateGate {
  const declared = capabilities?.capabilities;
  if (declared?.traceAggregate !== true) return { status: 'unavailable' };
  if (requiresRootSpanFields && declared.traceQueryRootSpanFields !== true) return { status: 'unavailable' };

  const where = buildTraceAggregateWhere(dimensionalFilter);
  if (!where.supported) return { status: 'unsupported-filter', unsupportedFields: where.unsupportedFields };

  return {
    status: 'ready',
    scope: {
      timeRange: toTraceAggregateTimeRange(timestamp),
      ...(where.where ? { where: where.where } : {}),
      interval: traceAggregateInterval(timestamp),
      window: timestamp,
    },
  };
}

/** Whether a span-aggregate card can render with the store's `capabilities`, and the request scope when it can. */
export function spanAggregateGate(
  capabilities: GetObservabilityCapabilitiesResponse | undefined,
  { timestamp, dimensionalFilter }: PageFilters,
): SpanAggregateGate {
  if (capabilities?.capabilities.spanAggregate !== true) return { status: 'unavailable' };

  const where = buildSpanAggregateWhere(dimensionalFilter);
  if (!where.supported) return { status: 'unsupported-filter', unsupportedFields: where.unsupportedFields };

  return {
    status: 'ready',
    scope: {
      timeRange: toTraceAggregateTimeRange(timestamp),
      ...(where.where ? { where: where.where } : {}),
      interval: traceAggregateInterval(timestamp),
      window: timestamp,
    },
  };
}

/**
 * Which Metrics page to render with the store's `capabilities` (`undefined` when they failed to load).
 * `unified` needs both trace and span aggregates; anything less gets `legacy`, the page as it was
 * before those routes existed. Studio can be upgraded without its storage, so the page never mixes
 * the two.
 */
export type MetricsLayout = 'unified' | 'legacy';

export function metricsLayout(capabilities: GetObservabilityCapabilitiesResponse | undefined): MetricsLayout {
  const declared = capabilities?.capabilities;
  return declared?.traceAggregate === true && declared.spanAggregate === true ? 'unified' : 'legacy';
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * The first day the trace store still has data for, from the `traceRetentionDays` capability, so
 * the date picker can block custom ranges that would only come back empty. `undefined` when the
 * store reports no limit (every OSS store) or the capabilities aren't known.
 */
export function traceRetentionMinDate(capabilities: GetObservabilityCapabilitiesResponse | undefined) {
  const days = capabilities?.capabilities.traceRetentionDays;
  if (days === undefined) return undefined;
  const oldest = new Date(Date.now() - days * DAY);
  return new Date(oldest.getFullYear(), oldest.getMonth(), oldest.getDate());
}
