import {
  ObservabilityCapabilityGate,
  ObservabilityCapabilityGateError,
  ObservabilityCapabilityGateSkeleton,
} from '@mastra/playground-ui/domains/observability/components/observability-capability-gate';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { ThreadsExplorerPage } from './threads-explorer-page';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';
import { predatesCapabilities } from '@/domains/observability/predates-capabilities';

export default function ThreadsPage() {
  const { data: capabilities, isLoading, error, refetch, isRefetching } = useObservabilityCapabilities();
  if (isLoading) return <ObservabilityCapabilityGateSkeleton heading="Threads" />;
  // Capabilities that loaded once stay in use when a later refresh fails.
  if (error && !capabilities && !predatesCapabilities(error)) {
    return (
      <ObservabilityCapabilityGateError
        heading="Threads"
        error={error}
        onRetry={() => void refetch()}
        retrying={isRefetching}
        sessionExpired={<StudioSessionExpired variant="fill" />}
      />
    );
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
