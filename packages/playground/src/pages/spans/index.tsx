import {
  ObservabilityCapabilityGate,
  ObservabilityCapabilityGateSkeleton,
} from '@mastra/playground-ui/domains/observability/components/observability-capability-gate';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { SpansExplorerPage } from './spans-explorer-page';

export default function SpansPage() {
  const { data: capabilities, isLoading } = useObservabilityCapabilities();
  if (isLoading) return <ObservabilityCapabilityGateSkeleton heading="Spans" />;

  return (
    <ObservabilityCapabilityGate
      // Servers without the capabilities endpoint predate span queries.
      enabled={!!capabilities?.capabilities.spanQuery}
      heading="Spans"
      title="Query spans capability not activated"
      description="Your observability storage does not support span queries. Switch to a store that declares the span-query capability to list spans."
    >
      {capabilities && <SpansExplorerPage capabilities={capabilities} />}
    </ObservabilityCapabilityGate>
  );
}
