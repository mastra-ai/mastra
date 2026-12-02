import { TraceScoresList } from '@mastra/playground-ui/domains/scores/components/trace-scores-list';
import type { FeedbackOptions } from '@mastra/playground-ui/domains/traces/components/feedback-options';
import {
  SpanDataPanelError,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { getTraceThreadId } from '@mastra/playground-ui/domains/traces/components/trace-thread-context';
import { useDownloadTraceJson } from '@mastra/playground-ui/domains/traces/hooks/use-download-trace-json';
import { is404NotFoundError } from '@mastra/react/hooks/query';
import { useScorers, useTraceSpanScores, useTriggerScorer } from '@mastra/react/hooks/scores';
import { useSpanDetail, useSpanFeedback, useTraceFeedback } from '@mastra/react/hooks/traces';
import type { ReactNode } from 'react';
import { useFullTrace, useFullTraceSpans } from '../hooks/use-full-trace-spans';
import { LiveSpanInput, LiveSpanOutput, LiveTraceMessages } from './live-parts';
import { SpanFeedbackTab } from './span-feedback-tab';
import { TraceFeedbackTab } from './trace-feedback-tab';

/*
 * Studio's parts for the slots of a `TracePanel`: each reads the open trace (and span) from the panel and
 * loads, through the Mastra client, what its slot draws, then picks the part to render: its skeleton while
 * the records load, its error part when they failed, the part itself once they arrived.
 */

/** The Messages view: the agent turn the trace recorded, with the chat's live tool cards. */
export function StudioTraceMessages({ onHighlightSpans }: { onHighlightSpans?: (spanIds: string[]) => void }) {
  const { data, isLoading, error } = useFullTrace();
  if (isLoading) return <TracePanel.MessagesSkeleton />;
  if (error) return <TracePanel.MessagesError error={error} />;
  if (!data) return null;
  return <LiveTraceMessages spans={data.spans} onHighlightSpans={onHighlightSpans} />;
}

export interface StudioTraceSideProps {
  /** Shows the Messages view when the trace is an agent turn on a thread. */
  withMessages?: boolean;
  onHighlightSpans?: (spanIds: string[]) => void;
  /** Shows the Feedback view and loads the trace's feedback. */
  withFeedback?: boolean;
  feedbackOptions?: FeedbackOptions;
  /** Opens a score of the Scores view; the app owns routing. Without it, the column shows no Scores view. */
  onScoreSelect?: (scoreId: string) => void;
  /** At the end of the tab row, e.g. "Open full thread". */
  actions?: ReactNode;
}

/** The column next to the spans: the trace's messages, its feedback and the root span's scores, with their counts. */
export function StudioTraceSide({
  withMessages = false,
  onHighlightSpans,
  withFeedback = false,
  feedbackOptions,
  onScoreSelect,
  actions,
}: StudioTraceSideProps) {
  const { traceId, rootSpan, anchorSpanId } = useTracePanel();
  const rootSpanId = rootSpan?.spanId;
  const hasMessages = withMessages && !!getTraceThreadId(rootSpan, anchorSpanId);
  // Tab badge counts; the tab bodies re-use these first-page queries through React Query's cache.
  const { data: feedback } = useTraceFeedback({ traceId, queryOptions: { enabled: withFeedback && !!traceId } });
  const { data: scores } = useTraceSpanScores({
    traceId,
    spanId: rootSpanId,
    queryOptions: { enabled: !!onScoreSelect && !!traceId && !!rootSpanId },
  });

  return (
    <TracePanel.Side
      messages={hasMessages && <StudioTraceMessages onHighlightSpans={onHighlightSpans} />}
      feedback={withFeedback && <TraceFeedbackTab key={traceId} traceId={traceId} feedbackOptions={feedbackOptions} />}
      feedbackCount={withFeedback ? feedback?.pagination?.total : undefined}
      scores={
        onScoreSelect &&
        rootSpanId && <TraceScoresList traceId={traceId} spanId={rootSpanId} onScoreSelect={onScoreSelect} />
      }
      scoresCount={scores?.pagination?.total}
      actions={actions}
    />
  );
}

export interface StudioSpanDetailProps {
  /** Shows the span's Feedback tab and loads its feedback. */
  withFeedback?: boolean;
  feedbackOptions?: FeedbackOptions;
}

/** The open span: its record, the tool registry and live tool cards in its tabs, and its feedback. */
export function StudioSpanDetail({ withFeedback = false, feedbackOptions }: StudioSpanDetailProps) {
  const { traceId, selectedSpanId } = useTracePanel();
  const isOpen = !!traceId && !!selectedSpanId;
  const detail = useSpanDetail({ traceId, spanId: selectedSpanId, queryOptions: { enabled: isOpen } });
  const traceSpans = useFullTraceSpans();
  const { data: feedback } = useSpanFeedback({
    traceId,
    spanId: selectedSpanId,
    queryOptions: { enabled: withFeedback && isOpen },
  });

  // Same part in every branch, so the column (and its open tab) stays mounted while the record loads.
  if (detail.isLoading) return <TracePanel.SpanDetail fallback={<SpanDataPanelSkeleton />} />;
  // A span the store doesn't know falls through to the part's "Span not found".
  if (detail.error && !is404NotFoundError(detail.error)) {
    return <TracePanel.SpanDetail fallback={<SpanDataPanelError error={detail.error} />} />;
  }

  return (
    <TracePanel.SpanDetail
      span={detail.data?.span}
      traceSpans={traceSpans}
      // Each tab loads what it draws when it opens: the tool registry, the live tool cards.
      input={<LiveSpanInput />}
      output={<LiveSpanOutput />}
      feedbackTabBadge={withFeedback ? feedback?.pagination?.total : undefined}
      feedbackTabSlot={
        withFeedback
          ? ({ traceId: id, spanId }) => (
              <SpanFeedbackTab key={`${id}:${spanId}`} traceId={id} spanId={spanId} feedbackOptions={feedbackOptions} />
            )
          : undefined
      }
    />
  );
}

/** "Score trace"'s dialog, with the scorers of the Mastra server. */
export function StudioScoreDialog() {
  return (
    <TracePanel.ScoreDialog>
      <StudioScorerPicker />
    </TracePanel.ScoreDialog>
  );
}

/** Mounted only while the dialog is open, so the scorers load when the reader asks to score. */
function StudioScorerPicker() {
  const scorers = useScorers();
  const triggerScorer = useTriggerScorer();
  if (scorers.isLoading) return <TracePanel.ScorerPickerSkeleton />;
  if (scorers.error) return <TracePanel.ScorerPickerError />;
  if (!scorers.data) return null;
  return <TracePanel.ScorerPicker scorers={scorers.data} onTriggerScorer={triggerScorer.mutateAsync} />;
}

/** "Download trace JSON", loading the full trace through the Mastra client. */
export function StudioDownloadButton() {
  const { download } = useDownloadTraceJson();
  return <TracePanel.DownloadButton onDownload={download} />;
}
