import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { TracePanelFrameProps } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useStudioTraceNavigation } from '@mastra/playground-ui/domains/traces/hooks/use-studio-trace-navigation';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { useTraceLightSpans } from '@mastra/react/hooks/traces';
import { useFullTraceSpans } from '../hooks/use-full-trace-spans';
import { StudioDownloadButton, StudioScoreDialog, StudioSpanDetail, StudioTraceSide } from './studio-trace-parts';
import { LiveKitRecordingReview } from '@/domains/voice/components/livekit-recording-review';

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
  /** Shows the trace's and the open span's Feedback views. */
  withFeedback?: boolean;
  /** Opens a score from the Scores view; without it, the panel shows no Scores view. */
  onScoreSelect?: (traceId: string, scoreId: string) => void;
}

/**
 * Studio's trace → span drilldown drawer: a `TracePanel` composition that loads the trace's spans through the
 * Mastra client and holds the slots that draw them with their skeletons until they land. Its other parts
 * each load what they draw.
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
  withFeedback = false,
  onScoreSelect,
}: TraceSpanPanelProps) {
  const { navigate } = useLinkComponent();
  // Studio opens the entity, tools and delegated agents through its router; the trace page is the caller's.
  const navigation = { ...useStudioTraceNavigation(), onOpenTrace: traceHref ? () => navigate(traceHref) : undefined };
  const hasSide = withFeedback || !!onScoreSelect;
  const { data, isLoading } = useTraceLightSpans({ traceId, queryOptions: { enabled: !!traceId } });
  const spans = data?.spans;

  return (
    <TracePanel
      traceId={traceId}
      spans={spans}
      anchorSpanId={anchorSpanId}
      selectedSpanId={selectedSpanId}
      onSpanSelect={onSpanSelect}
      onClose={onClose}
      navigation={navigation}
    >
      <TracePanel.Frame
        size={size}
        depth={depth}
        header={
          <TracePanel.Header
            title={<TracePanel.TraceId />}
            actions={
              <>
                {traceId && <LiveKitRecordingReview key={traceId} traceId={traceId} spans={spans} />}
                <TracePanel.ScoreButton />
                <TracePanel.OpenPageButton />
                <StudioDownloadButton />
                <TracePanel.CloseButton />
              </>
            }
          />
        }
        summary={isLoading ? <TracePanel.SummarySkeleton /> : <TraceSummary />}
        body={
          <TracePanel.Body
            side={
              hasSide &&
              (isLoading ? (
                <TracePanel.SideSkeleton />
              ) : (
                <StudioTraceSide
                  withFeedback={withFeedback}
                  onScoreSelect={onScoreSelect && traceId ? scoreId => onScoreSelect(traceId, scoreId) : undefined}
                />
              ))
            }
            main={
              <TracePanel.Main
                toolbar={
                  <TracePanel.SpansToolbar search={<TracePanel.Search />} actions={<TracePanel.SpanViewSwitch />} />
                }
                notices={<TracePanel.RootError />}
                spans={isLoading ? <TracePanel.SpansSkeleton /> : <TraceSpans />}
              />
            }
            span={<StudioSpanDetail withFeedback={withFeedback} />}
          />
        }
        dialogs={<StudioScoreDialog />}
      />
    </TracePanel>
  );
}

function TraceSummary() {
  return (
    <TracePanel.Summary entity={<TracePanel.Entity />} status={<TracePanel.Status />} stats={<TracePanel.Stats />} />
  );
}

function TraceSpans() {
  return <TracePanel.Spans traceSpans={useFullTraceSpans()} />;
}
