import type { AddDatasetItemParams, DatasetRecord } from '@mastra/client-js';
import type { ReactNode } from 'react';
import type { DrawerContentProps } from '@/ds/components/Drawer';

export type CreateDatasetDialogRenderProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: (datasetId: string) => void;
};

/** What the editors start from: JSON as text. */
export interface SaveAsDatasetItemInitialValues {
  input: string;
  groundTruth: string;
  /** JSON of the expected trajectory. */
  trajectory?: string;
  /** JSON of the tool mocks (array of `{ toolName, args, output }`). */
  toolMocks?: string;
}

export type SavedItem = Omit<AddDatasetItemParams, 'datasetId'>;

export type SaveAsDatasetItemDialogProps = {
  initialValues: SaveAsDatasetItemInitialValues;
  breadcrumb: ReactNode;
  isOpen: boolean;
  onClose: () => void;
  /** Sibling-drawer elevation (see `DrawerContent`); render after the panel it covers. */
  depth?: DrawerContentProps['depth'];
  source?: AddDatasetItemParams['source'];
  /** The dataset field: `SaveAsDatasetItemDialog.DatasetPicker` with the host's datasets, or its skeleton. */
  picker: ReactNode;
  /**
   * The dataset the item goes to: the host's pick, once it is one of the datasets it loaded. Saving waits for
   * it, so a pick that left the list (deleted, or created and not yet listed) is never sent.
   */
  datasetId?: string;
  /**
   * Adds the item to `datasetId`; the panel closes once it resolves. A rejection carrying schema errors shows
   * them under their field; any other is toasted.
   */
  onAdd: (datasetId: string, item: SavedItem) => Promise<void>;
  /** Rendered inside the panel, e.g. the host's create-dataset dialog, so it nests in the panel's focus scope. */
  children?: ReactNode;
};

export interface SaveAsDatasetPickerProps {
  /** The datasets to pick from, as the host loaded them. */
  datasets: DatasetRecord[];
  /** The picked dataset id; `''` when none is picked yet. */
  value: string;
  onValueChange: (datasetId: string) => void;
  /** When set, "Create dataset" is offered first and calls this instead of selecting. */
  onCreateDataset?: () => void;
}
