import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

/** What the save dialog sends: the parsed JSON of its fields. */
export interface DatasetSaveItem {
  input: unknown;
  /** Absent when the user left the ground truth empty. */
  groundTruth?: unknown;
}

/**
 * The host's dataset save for the chat. Rendering the provider offers "Save to dataset" on messages; the host
 * loads the datasets, saves the item and loads the conversation, and the chat only renders what it passes.
 */
export interface DatasetSaveContextValue {
  /**
   * The save dialog's dataset field: `SaveAsDatasetItemDialog.DatasetPicker` over the datasets the host loaded,
   * or its skeleton or error part.
   */
  picker: ReactNode;
  /** The dataset to save into: the user's pick, while the host still lists it. Saving waits for one. */
  datasetId?: string;
  /** Saves the item into the dataset. The dialog shows the progress, closes once it resolves, and toasts a rejection. */
  onSaveItem: (datasetId: string, item: DatasetSaveItem) => Promise<void>;
  /** Loads the thread's messages for "Save full conversation to dataset"; the button is hidden without it. */
  onLoadConversation?: () => Promise<MastraDBMessage[]>;
}

export const DatasetSaveContext = createContext<DatasetSaveContextValue | null>(null);

export function useDatasetSaveContext() {
  return useContext(DatasetSaveContext);
}
