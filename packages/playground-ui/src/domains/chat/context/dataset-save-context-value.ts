import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

/** What the chat hands the host's save dialog each time "Save to dataset" is used. */
export interface DatasetSaveDialogSlotProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** JSON the Input editor starts with: the message, or the conversation before its last reply. */
  initialInput: string;
  /** JSON the Ground Truth editor starts with: the conversation's last reply, or empty. */
  initialGroundTruth: string;
}

/**
 * Turns on "Save to dataset" in the chat. The host owns the data: it loads the thread's messages,
 * lists its datasets and saves the item, and the chat only opens the dialog.
 */
export interface DatasetSaveContextValue {
  /**
   * The host's save dialog: `DatasetSaveDialog` with the part its datasets query picks
   * (`Skeleton`, `Error`, `Empty`, then `Form` with an `onSave` that saves the item).
   */
  renderDialog: (props: DatasetSaveDialogSlotProps) => ReactNode;
  /** Loads the thread's stored messages when "Save full conversation to dataset" is clicked. */
  loadMessages: () => Promise<MastraDBMessage[]>;
}

export const DatasetSaveContext = createContext<DatasetSaveContextValue | null>(null);

export function useDatasetSaveContext() {
  return useContext(DatasetSaveContext);
}
