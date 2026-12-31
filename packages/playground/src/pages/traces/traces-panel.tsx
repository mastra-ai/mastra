import {
  TracesExplorer,
  useTraceUsageColumns,
  useTracesConfig,
  useTracesList,
  useTracesSelection,
} from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useStudioTraceNavigation } from '@mastra/playground-ui/domains/traces/hooks/use-studio-trace-navigation';
import { useOpenTraceUsage, useTraceOrBranchSpans } from '@mastra/react/hooks/traces';
import { memo } from 'react';
import { TracesDatasetDialog } from './traces-dataset-dialog';
import { TracesOpenFullThreadButton } from './traces-open-full-thread-button';
import { TracesPanelSpans } from './traces-panel-spans';
import { TracesScoreDrawer } from './traces-score-drawer';
import { TracesThreadDrawer } from './traces-thread-drawer';
import { OpenSpanFeedback } from '@/domains/traces/components/open-span-feedback';
import { OpenTraceFeedback } from '@/domains/traces/components/open-trace-feedback';
import { StudioScoreDialog } from '@/domains/traces/components/studio-score-dialog';
import { StudioTraceBody } from '@/domains/traces/components/studio-trace-body';
import { StudioTraceHeader } from '@/domains/traces/components/studio-trace-header';
import { StudioTraceMessages } from '@/domains/traces/components/studio-trace-messages';
import { StudioTraceToolbar } from '@/domains/traces/components/studio-trace-toolbar';

/**
 * The open trace's drawer: the Studio trace drawer inside the explorer's panel, with the list's
 * previous/next, "Add to dataset", the trace's usage, and the full thread, score and dataset drawers. Each
 * part loads, through the Mastra client, what it draws, once it shows, and renders its skeleton until then.
 */
export const TracesPanel = memo(function TracesPanel() {
  const { selectedTraceId: traceId, selectScore, highlightSpans } = useTracesSelection();
  const { rows } = useTracesList();
  const { withFeedback, feedbackOptions } = useTracesConfig();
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
        header={<StudioTraceHeader navigation={<TracesExplorer.PanelNavigation />} usage={usage} />}
        toolbar={
          <StudioTraceToolbar
            onScoreSelect={selectScore}
            feedback={withFeedback && <OpenTraceFeedback feedbackOptions={feedbackOptions} />}
            actions={<TracesExplorer.DatasetButton />}
          />
        }
        body={
          <StudioTraceBody
            spans={<TracesPanelSpans />}
            messages={
              <StudioTraceMessages onHighlightSpans={highlightSpans} leading={<TracesOpenFullThreadButton />} />
            }
            spanFeedback={withFeedback && <OpenSpanFeedback feedbackOptions={feedbackOptions} />}
          />
        }
        dialogs={<StudioScoreDialog />}
      />
      {/* Rendered after the trace drawer: drawers stack in DOM order. */}
      <TracesThreadDrawer />
      <TracesScoreDrawer />
      <TracesDatasetDialog />
    </TracesExplorer.Panel>
  );
});
