import { DatasetPicker } from './dataset-picker';
import { DatasetPickerError } from './dataset-picker-error';
import { DatasetPickerIncomplete } from './dataset-picker-incomplete';
import { DatasetPickerSkeleton } from './dataset-picker-skeleton';
import { SaveAsDatasetItemDialogRoot } from './save-as-dataset-item-dialog-root';

export const SaveAsDatasetItemDialog = Object.assign(SaveAsDatasetItemDialogRoot, {
  DatasetPicker,
  DatasetPickerSkeleton,
  DatasetPickerError,
  DatasetPickerIncomplete,
});
export type {
  CreateDatasetDialogRenderProps,
  SaveAsDatasetItemInitialValues,
  SaveAsDatasetItemDialogProps,
  SaveAsDatasetPickerProps,
} from './save-as-dataset-item-dialog-types';
