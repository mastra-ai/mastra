import { createContext, useContext } from 'react';

/** The trace's whole thread, stacked above the trace drawer once the reader opens it. */
export type TracesExplorerPanelThread = {
  /** Keep the thread drawer mounted and toggle `open`, so it animates in and out. */
  open: boolean;
  /** The last thread opened: kept while its drawer animates out. Empty before any. */
  threadId: string;
  /** Sibling-drawer elevation: the thread stacks above the trace drawer. */
  depth: 2;
  /** Back to the trace drawer underneath. */
  onClose: () => void;
};

/** The dialog that saves the open trace as a dataset item. */
export type TracesExplorerPanelDatasetDialog = {
  isOpen: boolean;
  traceId?: string;
  rootSpanId?: string;
  onClose: () => void;
};

export type TracesExplorerPanelContextValue = {
  thread: TracesExplorerPanelThread;
  openThread: (threadId: string) => void;
  datasetDialog: TracesExplorerPanelDatasetDialog;
  openDatasetDialog: (args: { traceId: string; rootSpanId: string | undefined }) => void;
  /** Drawer width as CSS: fits the trace's header, and widens while a span is open beside the span tree. */
  width: string;
  /** The score drawer stacks above the thread when the thread is open. */
  scoreDepth: 2 | 3;
};

export const TracesExplorerPanelContext = createContext<TracesExplorerPanelContextValue | undefined>(undefined);

/** The open trace's drawers, for the host's own parts (its thread drawer, its dataset dialog). */
export function useTracesExplorerPanel(): TracesExplorerPanelContextValue {
  const context = useContext(TracesExplorerPanelContext);
  if (!context) throw new Error('useTracesExplorerPanel must be used inside <TracesExplorer.Panel>');
  return context;
}
