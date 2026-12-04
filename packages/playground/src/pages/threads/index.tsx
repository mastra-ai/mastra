import {
  ObservabilityCapabilityGate,
  ObservabilityCapabilityGateError,
  ObservabilityCapabilityGateSkeleton,
} from '@mastra/playground-ui/domains/observability/components/observability-capability-gate';
import { useTraceColumnPreferences } from '@mastra/playground-ui/domains/traces/hooks/use-trace-column-preferences';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useTraceColumnPreferencesStorageKey } from '@mastra/react/hooks/traces';
import { ThreadsExplorerPage } from './threads-explorer-page';
import { predatesCapabilities } from '@/domains/observability/predates-capabilities';

export default function ThreadsPage() {
  const { data: capabilities, isLoading, error, refetch } = useObservabilityCapabilities();
  // The reader's columns, so the loading list shows the headers it will have.
  const columns = useTraceColumnPreferences({
    scope: 'threads',
    storageKey: useTraceColumnPreferencesStorageKey('threads'),
  });
  if (isLoading) {
    return (
      <ObservabilityCapabilityGateSkeleton heading="Threads" scope="threads" columnPreferences={columns.preferences} />
    );
  }
  // Capabilities that loaded once stay in use when a later refresh fails.
  if (error && !capabilities && !predatesCapabilities(error)) {
    return <ObservabilityCapabilityGateError heading="Threads" onRetry={() => void refetch()} />;
  }

  return (
    <ObservabilityCapabilityGate
      enabled={!!capabilities?.capabilities.threadQueryRows}
      heading="Threads"
      title="Query threads capability not activated"
      description="Your observability storage does not support thread row queries. Switch to a store that declares the thread-query-rows capability to list threads."
    >
      {capabilities && <ThreadsExplorerPage capabilities={capabilities} />}
    </ObservabilityCapabilityGate>
  );
}
