import { createContext, useContext } from 'react';
import type { DataPanelDrawerProps } from '@/ds/components/DataPanel';

export type PanelSize = NonNullable<DataPanelDrawerProps['size']>;

/** The trace's whole thread, stacked above the trace drawer once the reader opens it. */
export type TracesExplorerPanelThread = {
  /** Keep the thread drawer mounted and toggle `open`, so it animates in and out. */
  open: boolean;
  /** The open trace's thread while it is open; then the last one shown, kept while its drawer animates out. Empty before any. */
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
  /** Stacks the open trace's thread above its drawer. */
  openThread: () => void;
  datasetDialog: TracesExplorerPanelDatasetDialog;
  openDatasetDialog: (args: { traceId: string; rootSpanId: string | undefined }) => void;
  /** Drawer width: agent traces leave room for the Messages column, and an open span takes one more size. */
  size: PanelSize;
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
