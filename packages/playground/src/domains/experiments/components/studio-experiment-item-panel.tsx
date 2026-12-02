import type { ExperimentResultPanelProps } from '@mastra/playground-ui/domains/experiments';
import {
  ExperimentResultDetail,
  ExperimentResultPanel,
  useExperimentItemPanel,
} from '@mastra/playground-ui/domains/experiments';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useDatasetMutations, useScoresByExperimentId } from '@mastra/react/hooks/datasets';
import { ExperimentResultTracePanel } from './experiment-result-trace-panel';
import { StudioResultFeedbackTabs } from './result-panel/studio-result-feedback-tabs';
import { StudioResultUsage } from './result-panel/studio-result-usage';

export interface StudioExperimentItemPanelProps extends Pick<ExperimentResultPanelProps, 'fallback'> {
  /** Shows the Feedback tabs and fetches their feedback. */
  withFeedback: boolean;
  /** `drawer` (default) for a standalone overlay; `inline` when hosted in the route side panel. */
  variant?: ExperimentResultPanelProps['variant'];
}

/** The open item of the experiment page: its result, scores, trace, usage and feedback, and its review actions. */
export function StudioExperimentItemPanel({ withFeedback, variant, fallback }: StudioExperimentItemPanelProps) {
  const { currentItemId, experimentId, datasetId, experimentStatus, results, close, goToPreviousItem, goToNextItem } =
    useExperimentItemPanel();
  const result = currentItemId ? results.find(r => r.itemId === currentItemId) : undefined;
  const { data: scoresByItemId } = useScoresByExperimentId({
    experimentId,
    experimentStatus,
    queryOptions: { enabled: Boolean(experimentId) },
  });
  const scores = result ? scoresByItemId?.[result.itemId] : undefined;
  const { updateExperimentResult } = useDatasetMutations();

  const flagForReview = async (resultId: string) => {
    try {
      await updateExperimentResult.mutateAsync({ datasetId, experimentId, resultId, status: 'needs-review' });
      toast('Result flagged for review');
    } catch {
      toast.error('Failed to flag result for review');
    }
  };
  const completeReview = async (resultId: string) => {
    try {
      await updateExperimentResult.mutateAsync({ datasetId, experimentId, resultId, status: 'complete' });
      toast('Result marked as reviewed');
    } catch {
      toast.error('Failed to complete result');
    }
  };

  return (
    <ExperimentResultDetail
      scores={scores}
      resultId={result?.id}
      tracePanel={state => <ExperimentResultTracePanel state={state} scores={scores} withFeedback={withFeedback} />}
    >
      {({ featuredScoreId, onScoreClick, showTrace }) => (
        <ExperimentResultPanel
          variant={variant}
          result={result}
          itemId={currentItemId}
          fallback={fallback}
          onClose={close}
        >
          <ExperimentResultPanel.Header>
            <ExperimentResultPanel.RequestReview onRequestReview={flagForReview} />
            <ExperimentResultPanel.MarkReviewed onComplete={completeReview} />
            <ExperimentResultPanel.Actions>
              {showTrace && <ExperimentResultPanel.TraceButton onClick={showTrace} />}
              <ExperimentResultPanel.Nav onPrevious={goToPreviousItem} onNext={goToNextItem} />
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
