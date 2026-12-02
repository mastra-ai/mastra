import { Spinner } from '@mastra/playground-ui/components/Spinner';
import { useObservabilityViews } from '@mastra/playground-ui/domains/observability/hooks/use-observability-views';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import type { App } from '@modelcontextprotocol/ext-apps';
import { FEATURES } from './explorer-features';
import { ExplorerTabs } from './explorer-tabs';
import type { Opened } from './opened';
import type { View } from './view-labels';

/** The views the store supports and this caller's tools serve; a spinner until the store says which. */
export function ExplorerViews({ app, opened, onClearQuery }: { app: App; opened: Opened; onClearQuery: () => void }) {
  const trace = useObservabilityViews({ current: 'traces', features: FEATURES });
  // Waits for the first answer only: a failed request asked again (each tab's mount retries it) must not
  // unmount the tabs, which would ask again on their next mount.
  const { data, isFetched } = useObservabilityCapabilities();
  if (!isFetched) {
    return (
      <div className="flex min-h-25 items-center justify-center">
        <Spinner size="sm" aria-label="Loading observability" />
      </div>
    );
  }

  const views: View[] = [...trace.views];
  if (data?.capabilities.logs) views.push('logs');
  if (data?.capabilities.metrics) views.push('metrics');
  return <ExplorerTabs app={app} opened={opened} views={views} onClearQuery={onClearQuery} />;
}
