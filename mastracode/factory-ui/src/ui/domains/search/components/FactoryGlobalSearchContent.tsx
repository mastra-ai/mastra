import { useSessionHost } from '@mastra/playground-ui/domains/factory/session/thread/chat/context/SessionHostContext';
import { useBoardCatalog } from '@mastra/react/hooks/factory';
import { CommandEmpty, CommandInput, CommandList } from '@mastra/playground-ui/components/Command';
import { searchTerms } from '@mastra/factory/work-items/search-terms';
import { useState } from 'react';

import { useFactoriesQuery } from '../../../../hooks/useFactories';
import { useGlobalSearchNavigation } from '../hooks/useGlobalSearchNavigation';
import { useGlobalSearchSessions } from '../hooks/useGlobalSearchSessions';
import { useGlobalSearchWorkItems } from '../hooks/useGlobalSearchWorkItems';
import { createSessionSearchGroups, createWorkItemSearchResults, matchingResults } from '../services/searchResults';
import { GlobalSearchFactoriesResults } from './GlobalSearchFactoriesResults';
import { GlobalSearchNavigationResults } from './GlobalSearchNavigationResults';
import { GlobalSearchSessionResults } from './GlobalSearchSessionResults';
import { GlobalSearchSessionsStatus } from './GlobalSearchSessionsStatus';
import { GlobalSearchWorkItemResults } from './GlobalSearchWorkItemResults';
import { GlobalSearchWorkItemsStatus } from './GlobalSearchWorkItemsStatus';

export function FactoryGlobalSearchContent({ factoryId, closeSearch }: { factoryId: string; closeSearch: () => void }) {
  const { links } = useSessionHost();
  const factories = useFactoriesQuery().data ?? [];
  const activeFactory = factories.find(factory => factory.id === factoryId);
  const repositoryIds = activeFactory?.repositories.map(repository => repository.projectRepositoryId) ?? [];
  const searchableFactoryId = repositoryIds.length > 0 ? factoryId : undefined;
  const sessions = useGlobalSearchSessions(searchableFactoryId);
  const [query, setQuery] = useState('');
  const workItems = useGlobalSearchWorkItems(searchableFactoryId, query);
  const catalog = useBoardCatalog(searchableFactoryId);
  const { selectPath } = useGlobalSearchNavigation(closeSearch);

  const sessionGroups = createSessionSearchGroups({
    links,
    repositories: sessions.repositories,
    workItems: workItems.withSessions,
    boards: catalog.data,
  });
  const unstartedItems = createWorkItemSearchResults({
    links,
    workItems: workItems.unstarted,
    boards: catalog.data,
  });
  // The board's own search decides which session and card rows show; the palette ranks what is left.
  const terms = searchTerms(query);
  const sessionsPending = sessions.pending || workItems.pending;
  const hasRepositories = repositoryIds.length > 0;

  return (
    <>
      <CommandInput
        autoFocus
        onValueChange={setQuery}
        placeholder="Search sessions, reviews, #issues, pages, and Factories"
      />
      <CommandList scrollArea scrollAreaViewportClassName="max-h-dropdown">
        {!sessionsPending && <CommandEmpty>No matching results.</CommandEmpty>}
        <GlobalSearchNavigationResults factoryId={factoryId} onSelect={selectPath} />
        <GlobalSearchSessionResults
          title="Work Sessions"
          results={matchingResults(sessionGroups.work, terms)}
          onSelect={selectPath}
        />
        <GlobalSearchSessionResults
          title="Review Sessions"
          results={matchingResults(sessionGroups.review, terms)}
          onSelect={selectPath}
        />
        <GlobalSearchWorkItemResults
          results={matchingResults(unstartedItems, terms)}
          onSelect={result => selectPath(links.card(result.item.id), false)}
        />
        <GlobalSearchSessionResults
          title="User Sessions"
          results={matchingResults(sessionGroups.user, terms)}
          onSelect={selectPath}
        />
        {hasRepositories && (
          <>
            <GlobalSearchSessionsStatus pending={sessionsPending} failed={sessions.failed} onRetry={sessions.retry} />
            <GlobalSearchWorkItemsStatus failed={workItems.failed} onRetry={workItems.retry} />
          </>
        )}
        <GlobalSearchFactoriesResults factories={factories} activeFactoryId={factoryId} onSelect={selectPath} />
      </CommandList>
    </>
  );
}
