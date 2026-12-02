import {
  ObservabilityCapabilityGate,
  ObservabilityCapabilityGateSkeleton,
} from '@mastra/playground-ui/domains/observability/components/observability-capability-gate';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { ThreadsExplorerPage } from './threads-explorer-page';

export default function ThreadsPage() {
  // A server without the capabilities endpoint predates thread rows: it reads as not supporting them.
  const { data: capabilities, isLoading } = useObservabilityCapabilities();
  if (isLoading) return <ObservabilityCapabilityGateSkeleton heading="Threads" />;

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
