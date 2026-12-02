import { useTracesExplorerPanel } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useNavigate } from 'react-router';
import { TraceThreadPanel } from '@/domains/traces/components/trace-thread-panel';
import { traceScoreLink } from '@/lib/app-routing';

/** The trace's whole thread, stacked above the trace drawer once the reader opens it. */
export function TracesThreadDrawer({
  withQueryTrace,
  withFeedback,
}: {
  withQueryTrace: boolean;
  withFeedback: boolean;
}) {
  const navigate = useNavigate();
  const { thread } = useTracesExplorerPanel();
  return (
    <TraceThreadPanel
      {...thread}
      withQueryTrace={withQueryTrace}
      withFeedback={withFeedback}
      onOpenScore={(traceId, scoreId) => navigate(traceScoreLink(traceId, scoreId))}
    />
  );
}
