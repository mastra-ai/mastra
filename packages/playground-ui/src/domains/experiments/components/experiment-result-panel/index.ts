import { ExperimentResultPanelActions } from './experiment-result-panel-actions';
import { ExperimentResultPanelContent } from './experiment-result-panel-content';
import { ExperimentResultPanelDetails } from './experiment-result-panel-details';
import { ExperimentResultPanelExperimentLink } from './experiment-result-panel-experiment-link';
import { ExperimentResultPanelFeedbackTabs } from './experiment-result-panel-feedback-tabs';
import { ExperimentResultPanelHeader } from './experiment-result-panel-header';
import { ExperimentResultPanelMarkReviewed } from './experiment-result-panel-mark-reviewed';
import { ExperimentResultPanelMetrics } from './experiment-result-panel-metrics';
import { ExperimentResultPanelNav } from './experiment-result-panel-nav';
import { ExperimentResultPanelPayloads } from './experiment-result-panel-payloads';
import { ExperimentResultPanelRequestReview } from './experiment-result-panel-request-review';
import { ExperimentResultPanelRoot } from './experiment-result-panel-root';
import { ExperimentResultPanelScores } from './experiment-result-panel-scores';
import { ExperimentResultPanelTags } from './experiment-result-panel-tags';
import { ExperimentResultPanelTraceButton } from './experiment-result-panel-trace-button';
import { ExperimentResultPanelUsage } from './experiment-result-panel-usage';
import { ExperimentResultPanelUsageSkeleton } from './experiment-result-panel-usage-skeleton';

/**
 * An experiment result (or a review item) as a compound component that never fetches and takes no loading flag.
 * Each host composes the parts it serves: the experiment page offers "Request review" and the trace, the review
 * queue "Mark as reviewed" and a link to the experiment.
 *
 * @example
 * <ExperimentResultPanel result={result} onClose={close}>
 *   <ExperimentResultPanel.Header>
 *     <ExperimentResultPanel.RequestReview onRequestReview={() => flag(result.id)} />
 *     <ExperimentResultPanel.Actions>
 *       <ExperimentResultPanel.TraceButton onClick={showTrace} />
 *       <ExperimentResultPanel.Nav onPrevious={previous} onNext={next} />
 *     </ExperimentResultPanel.Actions>
 *   </ExperimentResultPanel.Header>
 *   <ExperimentResultPanel.Content>
 *     <ExperimentResultPanel.Metrics>
 *       {usage.isLoading ? <ExperimentResultPanel.UsageSkeleton /> : <ExperimentResultPanel.Usage usage={usage.data} />}
 *       <ExperimentResultPanel.Details />
 *       <ExperimentResultPanel.Tags onTagsChange={setTags} />
 *       <ExperimentResultPanel.Scores scores={scores} />
 *     </ExperimentResultPanel.Metrics>
 *     <ExperimentResultPanel.Payloads />
 *   </ExperimentResultPanel.Content>
 * </ExperimentResultPanel>
 */
export const ExperimentResultPanel = Object.assign(ExperimentResultPanelRoot, {
  Header: ExperimentResultPanelHeader,
  Actions: ExperimentResultPanelActions,
  RequestReview: ExperimentResultPanelRequestReview,
  MarkReviewed: ExperimentResultPanelMarkReviewed,
  ExperimentLink: ExperimentResultPanelExperimentLink,
  TraceButton: ExperimentResultPanelTraceButton,
  Nav: ExperimentResultPanelNav,
  Content: ExperimentResultPanelContent,
  FeedbackTabs: ExperimentResultPanelFeedbackTabs,
  Metrics: ExperimentResultPanelMetrics,
  Usage: ExperimentResultPanelUsage,
  UsageSkeleton: ExperimentResultPanelUsageSkeleton,
  Details: ExperimentResultPanelDetails,
  Tags: ExperimentResultPanelTags,
  Scores: ExperimentResultPanelScores,
  Payloads: ExperimentResultPanelPayloads,
});

export { useExperimentResultPanel } from './experiment-result-panel-context';
export type { ExperimentResultPanelContextValue, ExperimentResultPanelResult } from './experiment-result-panel-context';
export type { ExperimentResultPanelProps } from './experiment-result-panel-root';
export type { ExperimentResultPanelMarkReviewedProps } from './experiment-result-panel-mark-reviewed';
export type { ExperimentResultPanelNavProps } from './experiment-result-panel-nav';
export type { ExperimentResultPanelRequestReviewProps } from './experiment-result-panel-request-review';
export type { ExperimentResultPanelScore, ExperimentResultPanelScoresProps } from './experiment-result-panel-scores';
export type { ExperimentResultPanelTagsProps } from './experiment-result-panel-tags';
export type { ExperimentResultPanelFeedbackTabsProps } from './experiment-result-panel-feedback-tabs';
