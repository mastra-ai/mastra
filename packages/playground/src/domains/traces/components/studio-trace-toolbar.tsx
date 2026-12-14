import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { ReactNode } from 'react';
import { StudioDownloadButton } from './studio-download-button';
import { StudioTraceFeedback } from './studio-trace-feedback';
import { StudioTraceScores } from './studio-trace-scores';
import { LiveKitRecordingReview } from '@/domains/voice/components/livekit-recording-review';

export interface StudioTraceToolbarProps {
  /**
   * Opens a score picked in the Scores popover; the host decides where. Return `false` when it does not open
   * the score, to keep the popover open.
   */
  onScoreSelect: (scoreId: string) => boolean | void;
  /** The trace's feedback thread, e.g. `OpenTraceFeedback`; no Feedback action without it. */
  feedback?: ReactNode;
  /** Before the page and download buttons, e.g. "Add to dataset". */
  actions?: ReactNode;
}

/** The actions on the open trace: its recording, scores and feedback on the left; the host's actions, its page and its JSON on the right. */
export function StudioTraceToolbar({ onScoreSelect, feedback, actions }: StudioTraceToolbarProps) {
  const { traceId, spans } = useTracePanel();
  return (
    <TracePanel.Toolbar
      end={
        <>
          {actions}
          <TracePanel.OpenPageButton />
          <StudioDownloadButton />
        </>
      }
    >
      {traceId && <LiveKitRecordingReview key={traceId} traceId={traceId} spans={spans} />}
      <StudioTraceScores onScoreSelect={onScoreSelect} />
      {feedback && <StudioTraceFeedback>{feedback}</StudioTraceFeedback>}
    </TracePanel.Toolbar>
  );
}
