import type { ClientScoreRowData } from '@mastra/client-js';
import type { ExperimentResultDetailControls } from '@mastra/playground-ui/domains/experiments';
import { ExperimentResultPanel } from '@mastra/playground-ui/domains/experiments';
import { StudioResultFeedbackTabs } from './studio-result-feedback-tabs';
import { StudioResultUsage } from './studio-result-usage';

export type StudioResultBodyProps = Pick<ExperimentResultDetailControls, 'featuredScoreId' | 'onScoreClick'> & {
  /** Shows the Feedback tab and fetches its feedback. */
  withFeedback: boolean;
  /** The scores of the open result. */
  scores?: ClientScoreRowData[];
};

/** What Studio shows of the open result under its header: usage, details, tags, scores and payloads, and its feedback. */
export function StudioResultBody({ withFeedback, scores, featuredScoreId, onScoreClick }: StudioResultBodyProps) {
  return (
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
  );
}
