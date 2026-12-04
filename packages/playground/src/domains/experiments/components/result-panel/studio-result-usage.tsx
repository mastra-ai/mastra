import { ExperimentResultPanel, useExperimentResultPanel } from '@mastra/playground-ui/domains/experiments';
import { useExperimentResultUsage } from '../../hooks/use-experiment-result-usage';

/** The open result's cost, duration and tokens. It reads the usage of the result's trace and picks its state. */
export function StudioResultUsage() {
  const { result } = useExperimentResultPanel();
  const { usage, isLoading } = useExperimentResultUsage(result.traceId);
  if (isLoading) return <ExperimentResultPanel.UsageSkeleton />;
  return <ExperimentResultPanel.Usage usage={usage} />;
}
