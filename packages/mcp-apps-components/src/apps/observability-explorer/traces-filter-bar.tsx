import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTracesFilterSuggestionsQuery } from '@mastra/playground-ui/domains/traces/hooks/use-traces-filter-suggestions-query';
import { FEATURES } from './explorer-features';
import type { TracesQueryProps } from './traces-query-props';

/** The traces filter bar, its value suggestions loaded through the app's tools. */
export function TracesFilterBar({ filters, capabilities }: TracesQueryProps) {
  const suggestions = useTracesFilterSuggestionsQuery({ filters, capabilities, features: FEATURES });
  return <TracesExplorer.FilterBar suggestions={suggestions} />;
}
