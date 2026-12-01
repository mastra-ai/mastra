import { CommandGroup } from '@mastra/playground-ui/components/Command';
import type { ReactNode } from 'react';

import type { GlobalSearchSelectHandler } from '../services/searchNavigation';
import type { SessionSearchResult } from '../services/searchResults';
import { IconBranch } from '@mastra/playground-ui/icons/central/IconBranch';
import { IconPullRequest } from '@mastra/playground-ui/icons/central/IconPullRequest';
import { IconKanbanView } from '@mastra/playground-ui/icons/central/IconKanbanView';

import { GlobalSearchResultItem } from './GlobalSearchResultItem';

function sessionResultIcon(kind: SessionSearchResult['kind']): ReactNode {
  switch (kind) {
    case 'work-session':
      return <IconKanbanView />;
    case 'review-session':
      return <IconPullRequest />;
    case 'user-session':
      return <IconBranch />;
  }
}

export function GlobalSearchSessionResults({
  title,
  results,
  onSelect,
}: {
  title: 'Work Sessions' | 'Review Sessions' | 'User Sessions';
  results: readonly SessionSearchResult[];
  onSelect: GlobalSearchSelectHandler;
}) {
  if (results.length === 0) return null;

  return (
    <CommandGroup heading={title}>
      {results.map(result => (
        <GlobalSearchResultItem
          key={`${result.kind}:${result.id}`}
          icon={sessionResultIcon(result.kind)}
          result={result}
          onSelect={() => onSelect(result.path, result.preserveOrigin)}
        />
      ))}
    </CommandGroup>
  );
}
