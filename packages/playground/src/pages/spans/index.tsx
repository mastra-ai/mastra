import {
  ObservabilityCapabilityGate,
  ObservabilityCapabilityGateError,
  ObservabilityCapabilityGateSkeleton,
} from '@mastra/playground-ui/domains/observability/components/observability-capability-gate';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { SpansExplorerPage } from './spans-explorer-page';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';
import { predatesCapabilities } from '@/domains/observability/predates-capabilities';

export default function SpansPage() {
  const { data: capabilities, isLoading, error, refetch, isRefetching } = useObservabilityCapabilities();
  if (isLoading) return <ObservabilityCapabilityGateSkeleton heading="Spans" />;
  // Capabilities that loaded once stay in use when a later refresh fails.
  if (error && !capabilities && !predatesCapabilities(error)) {
    return (
      <ObservabilityCapabilityGateError
        heading="Spans"
        error={error}
        onRetry={() => void refetch()}
        retrying={isRefetching}
        sessionExpired={<StudioSessionExpired variant="fill" />}
      />
    );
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
