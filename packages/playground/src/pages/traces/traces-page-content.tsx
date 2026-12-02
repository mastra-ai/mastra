import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesFilters } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesListQuery } from '@mastra/playground-ui/domains/traces/hooks/use-traces-list-query';
import type { ReactNode } from 'react';
import { TracesChart } from './traces-chart';
import { TracesList } from './traces-list';
import { TracesPanel } from './traces-panel';
import { TracesToolbar } from './traces-toolbar';

type TracesPageContentProps = {
  filters: TracesFilters;
  capabilities: GetObservabilityCapabilitiesResponse;
  list: TracesListQuery;
};

/**
 * The page body: Studio's parts in the explorer's slots. The memoized parts take only the records they draw,
 * so a list refresh (a poll tick) re-renders the list and the panel, not the toolbar or the chart.
 */
export function TracesPageContent({ filters, capabilities, list }: TracesPageContentProps) {
  return (
    <TracesExplorer.Body
      toolbar={<TracesToolbar filters={filters} capabilities={capabilities} />}
      chart={<TracesChart filters={filters} capabilities={capabilities} />}
      fallback={list.error && <TracesExplorer.ListError error={list.error} />}
    >
      <TracesList
        hasNextPage={list.hasNextPage}
        isFetchingNextPage={list.isFetchingNextPage}
        fetchNextPage={list.fetchNextPage}
        hasError={!!list.error}
      />
      <TracesPanel />
    </TracesExplorer.Body>
  );
}

/**
 * Scoped instances render inside another page (e.g. the agent Traces tab) whose header has no breadcrumbs or
 * view switch, so they bring the page frame; /traces gets its header from the shared observability layout.
 */
export function TracesPageFrame({ isScoped, children }: { isScoped: boolean; children: ReactNode }) {
  if (isScoped) return <TracesExplorer.Layout>{children}</TracesExplorer.Layout>;
  return children;
}
