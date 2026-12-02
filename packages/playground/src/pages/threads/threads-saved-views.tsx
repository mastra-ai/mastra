import type { ObservabilityListUrlState } from '@mastra/playground-ui/domains/observability/hooks/use-observability-list-filters';
import { useObservabilitySavedViews } from '@mastra/playground-ui/domains/observability/saved-views';
import type { SavedViewColumnsControl } from '@mastra/playground-ui/domains/observability/saved-views';
import { ThreadsExplorer } from '@mastra/playground-ui/domains/threads/components/threads-explorer';

export type ThreadsSavedViewsProps = {
  urlState: ObservabilityListUrlState;
  columns: SavedViewColumnsControl;
};

/** The threads page's saved views, from a `SavedViewsProvider` above the page; nothing without one. */
export function ThreadsSavedViews({ urlState, columns }: ThreadsSavedViewsProps) {
  const views = useObservabilitySavedViews({ page: 'threads', ...urlState, columns });
  if (!views) return null;
  return <ThreadsExplorer.SavedViews views={views} />;
}
