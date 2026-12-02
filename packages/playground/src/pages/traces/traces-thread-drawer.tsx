import {
  useTracesConfig,
  useTracesExplorerPanel,
} from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useNavigate } from 'react-router';
import { TraceFeedbackTab } from '@/domains/traces/components/trace-feedback-tab';
import { TraceThreadPanel } from '@/domains/traces/components/trace-thread-panel';
import { traceScoreLink } from '@/lib/app-routing';

/** The trace's whole thread, stacked above the trace drawer once the reader opens it. */
export function TracesThreadDrawer() {
  const navigate = useNavigate();
  const { thread } = useTracesExplorerPanel();
  const { withFeedback, feedbackOptions } = useTracesConfig();
  return (
    <TraceThreadPanel
      {...thread}
      turnFeedback={
        withFeedback
          ? traceId => (
              <TraceFeedbackTab key={traceId} traceId={traceId} variant="thread" feedbackOptions={feedbackOptions} />
            )
          : undefined
      }
      onOpenScore={(traceId, scoreId) => navigate(traceScoreLink(traceId, scoreId))}
    />
  );
}
