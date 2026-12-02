import {
  ExperimentResultPanelContent,
  ExperimentResultPanelFeedbackTabs,
  ExperimentResultPanelPayloads,
} from './experiment-result-panel-body';
import {
  ExperimentResultPanelActions,
  ExperimentResultPanelExperimentLink,
  ExperimentResultPanelHeader,
  ExperimentResultPanelMarkReviewed,
  ExperimentResultPanelNav,
  ExperimentResultPanelRequestReview,
  ExperimentResultPanelTraceButton,
} from './experiment-result-panel-header';
import {
  ExperimentResultPanelDetails,
  ExperimentResultPanelMetrics,
  ExperimentResultPanelScores,
  ExperimentResultPanelTags,
  ExperimentResultPanelUsage,
  ExperimentResultPanelUsageSkeleton,
} from './experiment-result-panel-metrics';
import { ExperimentResultPanelRoot } from './experiment-result-panel-root';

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
export type {
  ExperimentResultPanelMarkReviewedProps,
  ExperimentResultPanelNavProps,
  ExperimentResultPanelRequestReviewProps,
} from './experiment-result-panel-header';
export type {
  ExperimentResultPanelScore,
  ExperimentResultPanelScoresProps,
  ExperimentResultPanelTagsProps,
} from './experiment-result-panel-metrics';
export type { ExperimentResultPanelFeedbackTabsProps } from './experiment-result-panel-body';
