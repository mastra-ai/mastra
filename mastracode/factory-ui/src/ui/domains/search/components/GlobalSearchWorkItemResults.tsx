import { CommandGroup } from '@mastra/playground-ui/components/Command';
import { IconTicket } from '@mastra/playground-ui/icons/central/IconTicket';

import type { WorkItemSearchResult } from '../services/searchResults';
import { GlobalSearchResultItem } from './GlobalSearchResultItem';

export function GlobalSearchWorkItemResults({
  results,
  onSelect,
}: {
  results: readonly WorkItemSearchResult[];
  onSelect: (result: WorkItemSearchResult) => void;
}) {
  if (results.length === 0) return null;

  return (
    <CommandGroup heading="Work Items">
      {results.map(result => (
        <GlobalSearchResultItem
          key={result.id}
          icon={<IconTicket />}
          result={result}
          onSelect={() => onSelect(result)}
        />
      ))}
    </CommandGroup>
  );
}
