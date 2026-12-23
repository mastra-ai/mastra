import type { AggregateTracesResponse, GetTraceQueryFieldsResponse } from '@mastra/client-js';
import type { TraceMetadataFilterField, TraceQueryValuesResolver } from '@mastra/react/hooks/traces';
import type { TraceUsageSummary } from '../../trace-list-columns';
import type { TraceQueryRelatedScope } from '../../trace-query-filters';

/*
 * The data contract of the traces explorer. Every part renders from these records alone: the explorer
 * never fetches and takes no loading or error flag. Studio builds them through its Mastra client (the
 * `use-traces-*-query` hooks); any other host (e.g. an MCP server app) builds them from its own transport
 * and passes them down the same way, rendering a part's skeleton until its records have arrived.
 */

/** The metadata fields observed on traces in the explorer's window (trace query discovery). */
export type TracesExplorerDiscovery = {
  /** `metadata.<key>` fields, each with a lazy resolver of its observed values. */
  fields: readonly TraceMetadataFilterField[];
  canonicalFields: GetTraceQueryFieldsResponse['canonicalFields'];
};

/** The values the filter bar suggests for its fields. */
export type TracesExplorerFilterSuggestions = {
  /** Names of the root entities (agents, workflows…) the `Primitive name` field picks from. Omitted, it takes free text. */
  rootEntityNames?: string[];
  /** Environments the `Environment` field picks from. Omitted, it takes free text. */
  environments?: string[];
  /** A lazy resolver of the values observed for a field (`spans.model`, `metadata.region`…). Without it, those fields take free text. */
  resolveValues?: (scope: TraceQueryRelatedScope | 'trace', path: string) => TraceQueryValuesResolver;
};

/** Trace and error counts over the list's window, as `aggregateTraces()` returns them for the histogram request. */
export type TracesExplorerHistogram = {
  /** The window the counts cover: the request's `timeRange`. */
  timeRange: { from: string; to: string };
  rows: AggregateTracesResponse['rows'];
};

/** Token and estimated-cost totals by trace id. */
export type TracesExplorerUsage = ReadonlyMap<string, TraceUsageSummary>;

export const NO_TRACES_DISCOVERY: TracesExplorerDiscovery = { fields: [], canonicalFields: [] };
