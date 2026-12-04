import type { ClientScoreRowData } from '@mastra/client-js';
import { EntityType } from '@mastra/core/observability';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTraceListNavigation } from '../../hooks/use-trace-list-navigation';
import type { TraceNavigation } from '../trace-navigation';
import { TracePanel, useTracePanel } from '../trace-panel';
import type { TracePanelFrameProps, TracePanelSpan } from '../trace-panel';
import { getTraceRootSpan, getTraceThreadId } from '../trace-thread-context';
import type { TracesListViewTrace } from '../traces-list/traces-list-types';
import { useTracesList, useTracesSelection } from './traces-explorer-context';
import { TracesExplorerPanelContext, useTracesExplorerPanel } from './traces-explorer-panel-context';
import type { PanelSize, TracesExplorerPanelContextValue } from './traces-explorer-panel-context';
import { ScoreDataPanelView } from '@/domains/scores/components/score-data-panel-view';
import type { ScoreDataPanelDatasetDialogArgs } from '@/domains/scores/components/score-data-panel-view';

const NO_ROWS: TracesListViewTrace[] = [];

/** Only agent traces carry the Messages column, so others open one size smaller, with or without a span open. */
function panelSizeFor(isAgent: boolean, hasOpenSpan: boolean): PanelSize {
  if (hasOpenSpan) return isAgent ? 'full' : 'wide';
  return isAgent ? 'wide' : 'half';
}

type DatasetDialogTarget = { traceId: string; rootSpanId: string | undefined };

export type TracesExplorerPanelProps = {
  /**
   * The open trace's spans, light records are enough (`getTrace`, or `getBranch` for a branch). Omitted
   * while the host loads them: it then fills the slots that draw them with their skeletons.
   */
  spans?: TracePanelSpan[];
  /** The span a branch view is anchored on; omitted, the panel anchors on the root span. */
  anchorSpanId?: string;
  /** Where the panel opens things (the entity, tools, delegated agents, the trace's own page): the host's callbacks. */
  navigation?: TraceNavigation;
  /**
   * Keep the span column open with no span selected (see `TracePanel`'s `keepSpan`); the drawer then opens
   * at the size it takes for an open span, so the main and span columns both fit.
   */
  keepSpan?: boolean;
  /** The drawer (`TracesExplorer.PanelFrame`), then whatever the host stacks above it (thread, score, dialogs). */
  children: ReactNode;
};

/**
 * The open trace, as a `TracePanel` root bound to the explorer's selection: the open trace, span, span
 * layout and span tab, and the list it steps through (`TracesExplorer.PanelNavigation`). It also holds the drawers stacked above it (the
 * trace's thread, the selected score, the dataset dialog). Compose `TracesExplorer.PanelFrame` with
 * `TracePanel` parts inside it; nothing fetches, each part draws the records the host hands it.
 */
export function TracesExplorerPanel({
  spans,
  anchorSpanId,
  navigation,
  keepSpan = false,
  children,
}: TracesExplorerPanelProps) {
  const { rows = NO_ROWS } = useTracesList();
  const { selection, closeTrace, selectSpan, setSpanView, setSpanTab } = useTracesSelection();
  const traceId = selection.traceId;

  // Keyed by trace id so selecting another trace (row click, prev/next) falls back to the trace drawer.
  const [threadTraceId, setThreadTraceId] = useState<string>();
  // The last thread opened: kept while its drawer animates out.
  const [threadId, setThreadId] = useState('');
  const [datasetTarget, setDatasetTarget] = useState<DatasetDialogTarget>();

  const isThreadOpen = !!traceId && threadTraceId === traceId;
  // The listed row knows the entity on click; the root span covers deep-linked traces outside the list.
  const listedRow = rows.find(row => row.traceId === traceId);
  const entityType = listedRow?.entityType ?? getTraceRootSpan(spans, anchorSpanId)?.entityType;

  const value: TracesExplorerPanelContextValue = {
    thread: { open: isThreadOpen, threadId, depth: 2, onClose: () => setThreadTraceId(undefined) },
    openThread: nextThreadId => {
      setThreadId(nextThreadId);
      setThreadTraceId(traceId);
    },
    datasetDialog: {
      isOpen: !!datasetTarget,
      traceId: datasetTarget?.traceId,
      rootSpanId: datasetTarget?.rootSpanId,
      onClose: () => setDatasetTarget(undefined),
    },
    openDatasetDialog: setDatasetTarget,
    size: panelSizeFor(entityType === EntityType.AGENT, keepSpan || !!selection.spanId),
    scoreDepth: isThreadOpen ? 3 : 2,
  };

  return (
    <TracesExplorerPanelContext.Provider value={value}>
      <TracePanel
        traceId={traceId}
        spans={spans}
        anchorSpanId={anchorSpanId}
        entityType={entityType}
        selectedSpanId={selection.spanId ?? null}
        keepSpan={keepSpan}
        onSpanSelect={id => selectSpan(id ?? null)}
        spanView={selection.spanView}
        onSpanViewChange={setSpanView}
        spanTab={selection.spanTab ?? 'details'}
        onSpanTabChange={setSpanTab}
        onClose={() => {
          setThreadTraceId(undefined);
          closeTrace();
        }}
        navigation={navigation}
      >
        {children}
      </TracePanel>
    </TracesExplorerPanelContext.Provider>
  );
}

export type TracesExplorerPanelFrameProps = Omit<TracePanelFrameProps, 'variant' | 'size' | 'depth' | 'title'>;

/** The trace drawer, sized for the open trace and named "Trace details". Takes the `TracePanel.Frame` slots. */
export function TracesExplorerPanelFrame(props: TracesExplorerPanelFrameProps) {
  const { size } = useTracesExplorerPanel();
  return <TracePanel.Frame {...props} title="Trace details" size={size} />;
}

/** Steps to the previous or next trace of the list. */
export function TracesExplorerPanelNavigation() {
  const { rows = NO_ROWS } = useTracesList();
  const { selection, selectTrace } = useTracesSelection();
  const { handlePreviousTrace, handleNextTrace } = useTraceListNavigation(rows, selection.traceId, null, selectTrace);
  return <TracePanel.Navigation onPrevious={handlePreviousTrace} onNext={handleNextTrace} />;
}

/** "Open full thread": opens the trace's thread in the drawer stacked above. Renders nothing for a trace without a thread. */
export function TracesExplorerOpenFullThreadButton() {
  const { rootSpan, anchorSpanId } = useTracePanel();
  const { openThread } = useTracesExplorerPanel();
  const threadId = getTraceThreadId(rootSpan, anchorSpanId);
  if (!threadId) return null;
  return <TracePanel.OpenFullThreadButton onClick={() => openThread(threadId)} />;
}

/** "Add to dataset": opens the host's dataset dialog (`useTracesExplorerPanel().datasetDialog`) on the open trace. */
export function TracesExplorerDatasetButton() {
  const { openDatasetDialog } = useTracesExplorerPanel();
  return <TracePanel.DatasetButton onSaveAsDatasetItem={openDatasetDialog} />;
}

export type TracesExplorerScoreDrawerProps = {
  /** The root span's scores the host loaded; the one the selection names opens in the drawer. */
  scores?: ClientScoreRowData[];
  /** Opens the trace a score ran on, or its span when `spanId` is given. Without it, the drawer shows both ids as text. */
  onOpenTrace?: (traceId: string, spanId?: string) => void;
  /** The dialog that saves the score as a dataset item. Without it, the drawer offers no "Save as dataset item". */
  renderDatasetDialog?: (args: ScoreDataPanelDatasetDialogArgs) => ReactNode;
};

/** The selected score's drawer, stacked above the trace (and its thread). Render it after the frame: drawers stack in DOM order. */
export function TracesExplorerScoreDrawer({
  scores,
  onOpenTrace,
  renderDatasetDialog,
}: TracesExplorerScoreDrawerProps) {
  const { selection, selectScore } = useTracesSelection();
  const { scoreDepth } = useTracesExplorerPanel();
  const score = selection.scoreId ? scores?.find(record => record.id === selection.scoreId) : undefined;
  return (
    <ScoreDataPanelView
      depth={scoreDepth}
      score={score}
      onClose={() => selectScore(null)}
      onOpenTrace={onOpenTrace}
      renderDatasetDialog={renderDatasetDialog}
    />
  );
}
