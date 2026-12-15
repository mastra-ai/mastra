import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

/** What the save dialog sends: the parsed JSON of its fields. */
export interface DatasetSaveItem {
  input: unknown;
  /** Absent when the user left the ground truth empty. */
  groundTruth?: unknown;
}

/** A save dialog's dataset pick. Each dialog keeps its own, empty each time it opens. */
export interface DatasetSavePick {
  datasetId: string;
  onDatasetIdChange: (datasetId: string) => void;
}

/**
 * The host's dataset save for the chat. Rendering the provider offers "Save to dataset" on messages; the host
 * loads the datasets, saves the item and loads the conversation, and the chat only renders what it passes.
 */
export interface DatasetSaveContextValue {
  /**
   * A save dialog's dataset field, for the dialog's own pick: `SaveAsDatasetItemDialog.DatasetPicker` over the
   * datasets the host loaded, or its skeleton or error part.
   */
  renderPicker: (pick: DatasetSavePick) => ReactNode;
  /** Whether the host lists the dataset. Only a listed pick is a destination, so saving waits for one. */
  isListedDataset: (datasetId: string) => boolean;
  /** Saves the item into the dataset. The dialog shows the progress, closes once it resolves, and toasts a rejection. */
  onSaveItem: (datasetId: string, item: DatasetSaveItem) => Promise<void>;
  /** Loads the thread's messages for "Save full conversation to dataset"; the button is hidden without it. */
  onLoadConversation?: () => Promise<MastraDBMessage[]>;
}

export const DatasetSaveContext = createContext<DatasetSaveContextValue | null>(null);

export function useDatasetSaveContext() {
  return useContext(DatasetSaveContext);
}
