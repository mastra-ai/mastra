import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesFilters } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTracesFilterSuggestionsRequest } from '@mastra/playground-ui/domains/traces/hooks/use-traces-filter-suggestions-request';
import { useTraceFilterSuggestions } from '@mastra/react/hooks/traces';
import { memo } from 'react';
import { STUDIO_TRACES_FEATURES } from './features';

type TracesToolbarProps = { filters: TracesFilters; capabilities: GetObservabilityCapabilitiesResponse };

/** The filter bar, with Studio's suggestions, and the columns menu. Memoized: list refreshes leave it alone. */
export const TracesToolbar = memo(function TracesToolbar({ filters, capabilities }: TracesToolbarProps) {
  const suggestions = useTraceFilterSuggestions(
    useTracesFilterSuggestionsRequest({ filters, capabilities, features: STUDIO_TRACES_FEATURES }),
  );
  return (
    <ActionRow>
      <ActionRow.Start>
        <TracesExplorer.FilterBar suggestions={suggestions} />
      </ActionRow.Start>
      <ActionRow.End>
        <TracesExplorer.ColumnsMenu />
      </ActionRow.End>
    </ActionRow>
  );
});
