import { CreateDatasetDialog } from '@mastra/playground-ui/domains/datasets';
import { TraceDatasetItemDialog } from '@mastra/playground-ui/domains/observability/components/trace-dataset-item-dialog';
import { useTraceAsItemData } from '@mastra/playground-ui/domains/observability/hooks/use-trace-as-item-data';
import { ScoreAsItemDialog } from '@mastra/playground-ui/domains/scores/components/score-as-item-dialog';
import { TracePanel, useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { getTraceThreadId } from '@mastra/playground-ui/domains/traces/components/trace-thread-context';
import {
  TracesExplorer,
  useTraceUsageColumns,
  useTracesConfig,
  useTracesExplorerPanel,
  useTracesList,
  useTracesSelection,
} from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useOpenTraceUsage } from '@mastra/playground-ui/domains/traces/hooks/use-open-trace-usage';
import { useStudioTraceNavigation } from '@mastra/playground-ui/domains/traces/hooks/use-studio-trace-navigation';
import { useTraceSpanScores } from '@mastra/react/hooks/scores';
import { useThreadHasOtherTraces, useTraceOrBranchSpans } from '@mastra/react/hooks/traces';
import { memo } from 'react';
import { useNavigate } from 'react-router';
import {
  StudioDownloadButton,
  StudioScoreDialog,
  StudioSpanDetail,
  StudioTraceSide,
} from '@/domains/traces/components/studio-trace-parts';
import { TraceThreadPanel } from '@/domains/traces/components/trace-thread-panel';
import { useFullTraceSpans } from '@/domains/traces/hooks/use-full-trace-spans';
import { LiveKitRecordingReview } from '@/domains/voice/components/livekit-recording-review';
import { paths, traceScoreLink } from '@/lib/app-routing';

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
  const isLoading = trace.isLoading;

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
        summary={
          isLoading ? (
            <TracePanel.SummarySkeleton />
          ) : (
            <TracePanel.Summary
              entity={<TracePanel.Entity />}
              status={<TracePanel.Status />}
              stats={<TracePanel.Stats usage={usage} />}
            />
          )
        }
        body={
          <TracePanel.Body
            side={isLoading ? <TracePanel.SideSkeleton /> : <TraceSide withFeedback={withFeedback} />}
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
      {/* Rendered after the trace drawer: drawers stack in DOM order. */}
      <ThreadDrawer withQueryTrace={withQueryTrace} withFeedback={withFeedback} />
      <ScoreDrawer />
      <DatasetDialog />
    </TracesExplorer.Panel>
  );
});

/** The open trace's spans, labelled with the signals that started them. */
function TraceSpans() {
  return <TracesExplorer.Spans traceSpans={useFullTraceSpans()} />;
}

/** Messages, feedback and scores next to the spans; a message's spans highlight in the tree. */
function TraceSide({ withFeedback }: { withFeedback: boolean }) {
  const { highlightSpans, selectScore } = useTracesSelection();
  return (
    <StudioTraceSide
      withMessages
      onHighlightSpans={highlightSpans}
      withFeedback={withFeedback}
      onScoreSelect={selectScore}
      actions={<OpenFullThreadButton />}
    />
  );
}

/** "Open full thread", offered only when the trace's thread holds other turns than this one. */
function OpenFullThreadButton() {
  const { rootSpan, anchorSpanId } = useTracePanel();
  const threadId = getTraceThreadId(rootSpan, anchorSpanId);
  const threadHasOtherTraces = useThreadHasOtherTraces({ threadId, queryOptions: { enabled: !!threadId } });
  if (!threadHasOtherTraces) return null;
  return <TracesExplorer.OpenFullThreadButton />;
}

/** The trace's whole thread, stacked above the trace drawer once the reader opens it. */
function ThreadDrawer({ withQueryTrace, withFeedback }: { withQueryTrace: boolean; withFeedback: boolean }) {
  const navigate = useNavigate();
  const { thread } = useTracesExplorerPanel();
  return (
    <TraceThreadPanel
      {...thread}
      withQueryTrace={withQueryTrace}
      withFeedback={withFeedback}
      onOpenScore={(traceId, scoreId) => navigate(traceScoreLink(traceId, scoreId))}
    />
  );
}

/** The selected score of the root span, in its own drawer. */
function ScoreDrawer() {
  const navigate = useNavigate();
  const { traceId, rootSpan } = useTracePanel();
  const { data } = useTraceSpanScores({
    traceId,
    spanId: rootSpan?.spanId,
    queryOptions: { enabled: !!traceId && !!rootSpan },
  });
  return (
    <TracesExplorer.ScoreDrawer
      scores={data?.scores}
      onOpenTrace={(id, spanId) => navigate(paths.traceLink(id, spanId))}
      renderDatasetDialog={dialog => <ScoreAsItemDialog {...dialog} />}
    />
  );
}

/** Saves the open trace as a dataset item: the trace loads once the dialog is asked for, which opens once it has. */
function DatasetDialog() {
  const { datasetDialog } = useTracesExplorerPanel();
  const { isOpen, traceId, rootSpanId, onClose } = datasetDialog;
  const data = useTraceAsItemData({ traceId, rootSpanId, enabled: isOpen });

  return (
    <TraceDatasetItemDialog
      rootSpan={data.rootSpan}
      trajectory={data.trajectory}
      traceId={traceId}
      isOpen={isOpen && !data.isLoading}
      onClose={onClose}
      renderCreateDatasetDialog={props => <CreateDatasetDialog {...props} />}
    />
  );
}
