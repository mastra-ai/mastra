import { DatasetSaveDialogEmpty } from './dataset-save-dialog-empty';
import { DatasetSaveDialogError } from './dataset-save-dialog-error';
import { DatasetSaveDialogForm } from './dataset-save-dialog-form';
import { DatasetSaveDialogRoot } from './dataset-save-dialog-root';
import { DatasetSaveDialogSkeleton } from './dataset-save-dialog-skeleton';

/**
 * "Save to Dataset" as a compound: the dialog frame, then the part the host picks where it loads its
 * datasets. The frame stays open while the part changes, so a retry swaps the error for the form
 * without closing the dialog.
 *
 * @example
 * function MyDatasetSaveDialog({ open, onOpenChange, initialInput, initialGroundTruth }: DatasetSaveDialogSlotProps) {
 *   const { addItem } = useDatasetMutations();
 *   return (
 *     <DatasetSaveDialog open={open} onOpenChange={onOpenChange} pending={addItem.isPending}>
 *       <DatasetsPart initialInput={initialInput} initialGroundTruth={initialGroundTruth} onSave={addItem.mutateAsync} />
 *     </DatasetSaveDialog>
 *   );
 * }
 *
 * function DatasetsPart({ onSave, ...initial }) {
 *   const { data, isPending, error, refetch, isRefetching } = useDatasets();
 *   if (isPending) return <DatasetSaveDialog.Skeleton />;
 *   if (error && !data) return <DatasetSaveDialog.Error onRetry={() => void refetch()} retrying={isRefetching} />;
 *   if (!data || data.datasets.length === 0) return <DatasetSaveDialog.Empty />;
 *   return <DatasetSaveDialog.Form datasets={data.datasets} onSave={onSave} {...initial} />;
 * }
 */
export const DatasetSaveDialog = Object.assign(DatasetSaveDialogRoot, {
  Form: DatasetSaveDialogForm,
  Skeleton: DatasetSaveDialogSkeleton,
  Error: DatasetSaveDialogError,
  Empty: DatasetSaveDialogEmpty,
});

export type { DatasetSaveDialogProps } from './dataset-save-dialog-root';
export type { DatasetSaveDialogFormProps, DatasetSaveItem } from './dataset-save-dialog-form';
export type { DatasetSaveDialogErrorProps } from './dataset-save-dialog-error';
