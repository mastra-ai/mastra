import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTracesFilterSuggestionsRequest } from '@mastra/playground-ui/domains/traces/hooks/use-traces-filter-suggestions-request';
import { useTraceFilterSuggestions } from '@mastra/react/hooks/traces';
import { FEATURES } from './explorer-features';
import type { TracesQueryProps } from './traces-query-props';

/** The traces filter bar, its value suggestions loaded through the app's tools. */
export function TracesFilterBar({ filters, capabilities }: TracesQueryProps) {
  const suggestions = useTraceFilterSuggestions(
    useTracesFilterSuggestionsRequest({ filters, capabilities, features: FEATURES }),
  );
  return <TracesExplorer.FilterBar suggestions={suggestions} />;
}
