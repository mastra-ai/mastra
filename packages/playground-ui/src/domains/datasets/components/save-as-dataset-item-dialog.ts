import {
  DatasetPicker,
  DatasetPickerError,
  DatasetPickerSkeleton,
  SaveAsDatasetItemDialogRoot,
} from './save-as-dataset-item-dialog-parts';

export const SaveAsDatasetItemDialog = Object.assign(SaveAsDatasetItemDialogRoot, {
  DatasetPicker,
  DatasetPickerSkeleton,
  DatasetPickerError,
});
export type {
  CreateDatasetDialogRenderProps,
  SaveAsDatasetItemInitialValues,
  SaveAsDatasetItemDialogProps,
  SaveAsDatasetPickerProps,
} from './save-as-dataset-item-dialog-parts';
