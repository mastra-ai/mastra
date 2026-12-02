import { DatasetPickerLoadError } from '../dataset-picker-load-error';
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
  /** The picker when the host failed to load the datasets: retry, and "Create dataset" when offered. */
  DatasetPickerError: DatasetPickerLoadError,
});
export type {
  AddDatasetItemInitialValues,
  AddDatasetItemTarget,
  AddDatasetItemDialogProps,
} from './add-dataset-item-dialog-parts';
