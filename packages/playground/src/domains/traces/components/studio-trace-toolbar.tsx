import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { ReactNode } from 'react';
import { StudioDownloadButton } from './studio-download-button';
import { StudioTraceScores } from './studio-trace-scores';
import { LiveKitRecordingReview } from '@/domains/voice/components/livekit-recording-review';

export interface StudioTraceToolbarProps {
  /** Opens a score picked in the Scores popover; the host decides where. */
  onScoreSelect: (scoreId: string) => void;
  /** Before the page and download buttons, e.g. "Add to dataset". */
  actions?: ReactNode;
}

/** The actions on the open trace: its recording and its scores on the left; the host's actions, its page and its JSON on the right. */
export function StudioTraceToolbar({ onScoreSelect, actions }: StudioTraceToolbarProps) {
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
    </TracePanel.Toolbar>
  );
}
