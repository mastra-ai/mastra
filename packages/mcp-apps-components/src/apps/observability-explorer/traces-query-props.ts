import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { TracesFilters } from '@mastra/playground-ui/domains/traces/components/traces-explorer';

/** The trace list's filters and what the store supports: what the filter bar and the histogram query with. */
export type TracesQueryProps = { filters: TracesFilters; capabilities: GetObservabilityCapabilitiesResponse };
