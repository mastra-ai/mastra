import {
  useTracesExplorerPanel,
  useTracesSelection,
} from '@mastra/playground-ui/domains/traces/components/traces-explorer';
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
  const { selectedTraceId, selectScore } = useTracesSelection();
  return (
    <TraceThreadPanel
      {...thread}
      withQueryTrace={withQueryTrace}
      withFeedback={withFeedback}
      onOpenScore={(traceId, scoreId) => {
        // A score of the open trace stacks above its thread; another turn's score opens that trace instead.
        if (traceId === selectedTraceId) selectScore(scoreId);
        else void navigate(traceScoreLink(traceId, scoreId));
      }}
    />
  );
}
