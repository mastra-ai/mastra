import { AddDatasetItemDialogRoot } from './add-dataset-item-dialog-parts';
import { DatasetPicker, DatasetPickerSkeleton } from './dataset-picker';

/**
 * Add an item to a dataset in three steps: the input and its expected answer, tool mocks, then the request
 * context and expected trajectory. It never fetches: the host passes the target dataset (or a picker to choose
 * it) and adds the item through `onAdd`.
 */
export const AddDatasetItemDialog = Object.assign(AddDatasetItemDialogRoot, {
  DatasetPicker,
  DatasetPickerSkeleton,
});
export type {
  AddDatasetItemInitialValues,
  AddDatasetItemTarget,
  AddDatasetItemDialogProps,
} from './add-dataset-item-dialog-parts';
