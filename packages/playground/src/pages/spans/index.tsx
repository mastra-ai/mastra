import {
  ObservabilityCapabilityGate,
  ObservabilityCapabilityGateError,
  ObservabilityCapabilityGateSkeleton,
} from '@mastra/playground-ui/domains/observability/components/observability-capability-gate';
import { useTraceColumnPreferences } from '@mastra/playground-ui/domains/traces/hooks/use-trace-column-preferences';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useTraceColumnPreferencesStorageKey } from '@mastra/react/hooks/traces';
import { SpansExplorerPage } from './spans-explorer-page';
import { predatesCapabilities } from '@/domains/observability/predates-capabilities';

export default function SpansPage() {
  const { data: capabilities, isLoading, error, refetch } = useObservabilityCapabilities();
  // The reader's columns, so the loading list shows the headers it will have.
  const columns = useTraceColumnPreferences({
    scope: 'spans',
    storageKey: useTraceColumnPreferencesStorageKey('spans'),
  });
  if (isLoading) {
    return (
      <ObservabilityCapabilityGateSkeleton heading="Spans" scope="spans" columnPreferences={columns.preferences} />
    );
  }
  // Capabilities that loaded once stay in use when a later refresh fails.
  if (error && !capabilities && !predatesCapabilities(error)) {
    return <ObservabilityCapabilityGateError heading="Spans" onRetry={() => void refetch()} />;
  }

  return (
    <ObservabilityCapabilityGate
      enabled={!!capabilities?.capabilities.spanQuery}
      heading="Spans"
      title="Query spans capability not activated"
      description="Your observability storage does not support span queries. Switch to a store that declares the span-query capability to list spans."
    >
      {capabilities && <SpansExplorerPage capabilities={capabilities} />}
    </ObservabilityCapabilityGate>
  );
}
