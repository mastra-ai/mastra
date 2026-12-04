import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { ReactNode } from 'react';
import { StudioDownloadButton } from './studio-download-button';
import { LiveKitRecordingReview } from '@/domains/voice/components/livekit-recording-review';

export interface StudioTraceHeaderProps {
  /** Before the trace id, e.g. the list's previous/next buttons. */
  navigation?: ReactNode;
  /** After "Score", before the page, download and close buttons, e.g. "Add to dataset". */
  actions?: ReactNode;
}

/** The open trace's header as Studio draws it in every trace drawer: its id, its recording, and its actions. */
export function StudioTraceHeader({ navigation, actions }: StudioTraceHeaderProps) {
  const { traceId, spans } = useTracePanel();
  return (
    <TracePanel.Header
      navigation={navigation}
      title={<TracePanel.TraceId />}
      actions={
        <>
          {traceId && <LiveKitRecordingReview key={traceId} traceId={traceId} spans={spans} />}
          <TracePanel.ScoreButton />
          {actions}
          <TracePanel.OpenPageButton />
          <StudioDownloadButton />
          <TracePanel.CloseButton />
        </>
      }
    />
  );
}
