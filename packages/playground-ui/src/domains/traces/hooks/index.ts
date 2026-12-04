export { getAllSpanIds, getSpanDescendantIds } from './get-all-span-ids';
export {
  useTraceSearch,
  useTraceSearchResult,
  type TraceSearchResult,
  type UseTraceSearchResult,
} from './use-trace-search';
export { useStudioTraceNavigation } from './use-studio-trace-navigation';
export { useTraceSpanNavigation } from './use-trace-span-navigation';
export { useTraceListNavigation } from './use-trace-list-navigation';
export type { SetURLSearchParamsLike } from '@/lib/sort/use-url-sort';
export { useExpandedSpanIds } from './use-expanded-span-ids';
export { useVisibleTraceRows } from './use-visible-trace-rows';
export { useTraceColumnPreferences } from './use-trace-column-preferences';

// What the traces explorer asks for: each hook derives, from the explorer's filters, the arguments of the
// `@mastra/react/hooks/traces` data hook the host loads that record with (named in each hook's docs).
export { useTracesListRequest, type UseTracesListRequestArgs } from './use-traces-list-request';
export {
  useTracesDiscoveryRequest,
  type TracesDiscoveryRequest,
  type UseTracesDiscoveryRequestArgs,
} from './use-traces-discovery-request';
export {
  useTracesFilterSuggestionsRequest,
  type UseTracesFilterSuggestionsRequestArgs,
} from './use-traces-filter-suggestions-request';
export { useTracesHistogramRequest, type UseTracesHistogramRequestArgs } from './use-traces-histogram-request';
