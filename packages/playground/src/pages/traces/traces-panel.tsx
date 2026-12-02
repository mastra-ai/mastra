import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import {
  TracesExplorer,
  useTraceUsageColumns,
  useTracesConfig,
  useTracesList,
  useTracesSelection,
} from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useOpenTraceUsage } from '@mastra/playground-ui/domains/traces/hooks/use-open-trace-usage';
import { useStudioTraceNavigation } from '@mastra/playground-ui/domains/traces/hooks/use-studio-trace-navigation';
import { useTraceOrBranchSpans } from '@mastra/react/hooks/traces';
import { memo } from 'react';
import { TracesDatasetDialog } from './traces-dataset-dialog';
import { TracesPanelSide } from './traces-panel-side';
import { TracesPanelSpans } from './traces-panel-spans';
import { TracesScoreDrawer } from './traces-score-drawer';
import { TracesThreadDrawer } from './traces-thread-drawer';
import { StudioDownloadButton } from '@/domains/traces/components/studio-download-button';
import { StudioScoreDialog } from '@/domains/traces/components/studio-score-dialog';
import { StudioSpanDetail } from '@/domains/traces/components/studio-span-detail';
import { StudioTraceSummary } from '@/domains/traces/components/studio-trace-summary';
import { LiveKitRecordingReview } from '@/domains/voice/components/livekit-recording-review';

/**
 * The open trace's drawer, composed from the explorer's panel parts. It reads the open trace, the listed rows
 * and what the store supports from the explorer; each part loads, through the Mastra client, what it draws
 * (messages with live tool cards, span tabs, feedback, scores, the full thread, the dataset dialog), once it
 * shows, and renders its skeleton until then.
 */
export const TracesPanel = memo(function TracesPanel() {
  const { selectedTraceId: traceId } = useTracesSelection();
  const { rows } = useTracesList();
  const { withFeedback, withQueryTrace } = useTracesConfig();
  const { usageEnabled } = useTraceUsageColumns();
  const trace = useTraceOrBranchSpans({ traceId: traceId ?? null, listMode: 'traces', anchorSpanId: null });
  // Waits for the list so a deep-linked trace doesn't fetch its own usage before the rows arrive.
  const usage = useOpenTraceUsage({
    traceId,
    listedTraceIds: (rows ?? []).map(row => row.traceId),
    enabled: usageEnabled && !!rows,
  });
  // The entity, tools and delegated agents open their Studio pages; this is the trace's page already.
  const navigation = { ...useStudioTraceNavigation(), onOpenTrace: undefined };

  return (
    <TracesExplorer.Panel spans={trace.spans} anchorSpanId={trace.anchorSpanId} navigation={navigation}>
      <TracesExplorer.PanelFrame
        header={
          <TracePanel.Header
            navigation={<TracesExplorer.PanelNavigation />}
            title={<TracePanel.TraceId />}
            actions={
              <>
                {traceId && <LiveKitRecordingReview key={traceId} traceId={traceId} spans={trace.spans} />}
                <TracePanel.ScoreButton />
                <TracesExplorer.DatasetButton />
                <TracePanel.OpenPageButton />
                <StudioDownloadButton />
                <TracePanel.CloseButton />
              </>
            }
          />
        }
        summary={<StudioTraceSummary usage={usage} />}
        body={
          <TracePanel.Body
            side={<TracesPanelSide withFeedback={withFeedback} />}
            main={
              <TracePanel.Main
                toolbar={
                  <TracePanel.SpansToolbar search={<TracePanel.Search />} actions={<TracePanel.SpanViewSwitch />} />
                }
                notices={<TracePanel.RootError />}
                spans={<TracesPanelSpans />}
              />
            }
            span={<StudioSpanDetail withFeedback={withFeedback} />}
          />
        }
        dialogs={<StudioScoreDialog />}
      />
      {/* Rendered after the trace drawer: drawers stack in DOM order. */}
      <TracesThreadDrawer withQueryTrace={withQueryTrace} withFeedback={withFeedback} />
      <TracesScoreDrawer />
      <TracesDatasetDialog />
    </TracesExplorer.Panel>
  );
});
