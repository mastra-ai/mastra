import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { TracePanelFrameProps } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useStudioTraceNavigation } from '@mastra/playground-ui/domains/traces/hooks/use-studio-trace-navigation';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { useTraceSpans } from '@mastra/react/hooks/traces';
import type { ReactNode } from 'react';
import { StudioScoreDialog } from './studio-score-dialog';
import { StudioTraceBody } from './studio-trace-body';
import { StudioTraceHeader } from './studio-trace-header';
import { StudioTraceSpans } from './studio-trace-spans';
import { StudioTraceToolbar } from './studio-trace-toolbar';

export interface TraceSpanPanelProps {
  /** Keep the panel mounted and pass `undefined` to close it, so the drawer animates out. */
  traceId?: string;
  /** The span a branch view is anchored on; omitted, the panel anchors on the root span. */
  anchorSpanId?: string;
  /** Controlled span selection, `null` for none. */
  selectedSpanId: string | null;
  onSpanSelect: (spanId: string | undefined) => void;
  onClose: () => void;
  size?: TracePanelFrameProps['size'];
  depth?: TracePanelFrameProps['depth'];
  /** The trace page "Open trace page" goes to; without it, the panel offers none. */
  traceHref?: string;
  /** The trace's feedback thread, e.g. `OpenTraceFeedback`; no Feedback action without it. */
  feedback?: ReactNode;
  /**
   * Opens a score picked in the Scores popover; the host decides where. Return `false` when it does not open
   * the score, to keep the popover open.
   */
  onScoreSelect: (scoreId: string) => boolean | void;
  /** The open span's Feedback view, e.g. `OpenSpanFeedback`; the span offers no Feedback tab without it. */
  spanFeedback?: ReactNode;
}

/**
 * Studio's trace → span drilldown drawer: the Studio trace drawer around a `TracePanel` that loads the trace
 * through the Mastra client. Each slot reads that request (or its own) and holds its skeleton until what it
 * draws lands.
 */
export function TraceSpanPanel({
  traceId,
  anchorSpanId,
  selectedSpanId,
  onSpanSelect,
  onClose,
  size,
  depth,
  traceHref,
  feedback,
  spanFeedback,
  onScoreSelect,
}: TraceSpanPanelProps) {
  const { navigate } = useLinkComponent();
  // Studio opens the entity, tools and delegated agents through its router; the trace page is the caller's.
  const navigation = { ...useStudioTraceNavigation(), onOpenTrace: traceHref ? () => navigate(traceHref) : undefined };
  const { data } = useTraceSpans({ traceId, queryOptions: { enabled: !!traceId } });

  return (
    <TracePanel
      traceId={traceId}
      spans={data?.spans}
      anchorSpanId={anchorSpanId}
      selectedSpanId={selectedSpanId}
      onSpanSelect={onSpanSelect}
      onClose={onClose}
      navigation={navigation}
    >
      <TracePanel.Frame
        size={size}
        depth={depth}
        header={<StudioTraceHeader />}
        toolbar={<StudioTraceToolbar onScoreSelect={onScoreSelect} feedback={feedback} />}
        body={<StudioTraceBody spans={<StudioTraceSpans />} spanFeedback={spanFeedback} />}
        dialogs={<StudioScoreDialog />}
      />
    </TracePanel>
  );
}
