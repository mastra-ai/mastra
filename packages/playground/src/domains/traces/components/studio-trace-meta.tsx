import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { TraceUsageSummary } from '@mastra/playground-ui/domains/traces/trace-list-columns';
import { useFullTrace } from '../hooks/use-full-trace';

/** The header's metadata: the entity, the status and the stats, held by its skeleton until the trace lands. */
export function StudioTraceMeta({ usage }: { usage?: TraceUsageSummary }) {
  const { isLoading } = useFullTrace();
  if (isLoading) return <TracePanel.MetaSkeleton usage={Boolean(usage)} />;
  return (
    <TracePanel.Meta
      entity={<TracePanel.Entity />}
      status={<TracePanel.Status />}
      stats={<TracePanel.Stats usage={usage} />}
    />
  );
}
