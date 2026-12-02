import { MastraClientError } from '@mastra/client-js';
import {
  ObservabilityCapabilityGate,
  ObservabilityCapabilityGateError,
  ObservabilityCapabilityGateSkeleton,
} from '@mastra/playground-ui/domains/observability/components/observability-capability-gate';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { SpansExplorerPage } from './spans-explorer-page';

/** A server older than the capabilities endpoint answers 404: it predates span queries too. */
function predatesCapabilities(error: Error) {
  return error instanceof MastraClientError && error.status === 404;
}

export default function SpansPage() {
  const { data: capabilities, isLoading, error, refetch } = useObservabilityCapabilities();
  if (isLoading) return <ObservabilityCapabilityGateSkeleton heading="Spans" />;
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
