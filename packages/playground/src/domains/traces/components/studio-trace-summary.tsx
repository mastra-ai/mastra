import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { TraceUsageSummary } from '@mastra/playground-ui/domains/traces/trace-list-columns';
import { useFullTrace } from '../hooks/use-full-trace';

/** The summary row: the entity, the status and the stats, held by its skeleton until the trace lands. */
export function StudioTraceSummary({ usage }: { usage?: TraceUsageSummary }) {
  const { isLoading } = useFullTrace();
  if (isLoading) return <TracePanel.SummarySkeleton />;
  return (
    <TracePanel.Summary
      entity={<TracePanel.Entity />}
      status={<TracePanel.Status />}
      stats={<TracePanel.Stats usage={usage} />}
    />
  );
}
