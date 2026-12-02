import type { ClientScoreRowData } from '@mastra/client-js';
import type {
  ExperimentResultPanelNavProps,
  ExperimentResultPanelProps,
} from '@mastra/playground-ui/domains/experiments';
import { ExperimentResultDetail, ExperimentResultPanel } from '@mastra/playground-ui/domains/experiments';
import { ExperimentResultTracePanel } from './experiment-result-trace-panel';
import { StudioResultFeedbackTabs } from './result-panel/studio-result-feedback-tabs';
import { StudioResultUsage } from './result-panel/studio-result-usage';

export type StudioExperimentResultDetailProps = Pick<ExperimentResultPanelProps, 'result' | 'title' | 'onClose'> &
  ExperimentResultPanelNavProps & {
    scores?: ClientScoreRowData[];
    /** Shows the Feedback tabs and fetches their feedback. */
    withFeedback: boolean;
    /** Links to the experiment that produced the result. */
    experimentLink?: string;
    /** Completes the review of a result waiting for it. Omit it and no review action shows. */
    onComplete?: (resultId: string) => Promise<unknown>;
  };

/** A review-queue item: its result, scores, trace, usage and feedback, with a link to its experiment. */
export function StudioExperimentResultDetail({
  result,
  title,
  onClose,
  onPrevious,
  onNext,
  scores,
  withFeedback,
  experimentLink,
  onComplete,
}: StudioExperimentResultDetailProps) {
  return (
    <ExperimentResultDetail
      scores={scores}
      resultId={result?.id}
      tracePanel={state => <ExperimentResultTracePanel state={state} scores={scores} withFeedback={withFeedback} />}
    >
      {({ featuredScoreId, onScoreClick, showTrace }) => (
        <ExperimentResultPanel result={result} title={title} onClose={onClose}>
          <ExperimentResultPanel.Header>
            {onComplete && <ExperimentResultPanel.MarkReviewed onComplete={onComplete} />}
            <ExperimentResultPanel.Actions>
              {experimentLink && <ExperimentResultPanel.ExperimentLink href={experimentLink} />}
              {showTrace && <ExperimentResultPanel.TraceButton onClick={showTrace} />}
              <ExperimentResultPanel.Nav onPrevious={onPrevious} onNext={onNext} />
            </ExperimentResultPanel.Actions>
          </ExperimentResultPanel.Header>
          <StudioResultFeedbackTabs withFeedback={withFeedback}>
            <ExperimentResultPanel.Content>
              <ExperimentResultPanel.Metrics>
                <StudioResultUsage />
                <ExperimentResultPanel.Details />
                <ExperimentResultPanel.Tags />
                <ExperimentResultPanel.Scores
                  scores={scores ?? []}
                  onScoreClick={onScoreClick}
                  featuredScoreId={featuredScoreId}
                />
              </ExperimentResultPanel.Metrics>
              <ExperimentResultPanel.Payloads />
            </ExperimentResultPanel.Content>
          </StudioResultFeedbackTabs>
        </ExperimentResultPanel>
      )}
    </ExperimentResultDetail>
  );
}
