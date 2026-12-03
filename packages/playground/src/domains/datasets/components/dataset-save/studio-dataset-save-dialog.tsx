import { DatasetSaveDialog } from '@mastra/playground-ui/domains/chat';
import type { DatasetSaveDialogFormProps, DatasetSaveDialogSlotProps } from '@mastra/playground-ui/domains/chat';
import { useDatasetMutations, useDatasets } from '@mastra/react/hooks/datasets';

export interface StudioDatasetSaveDialogProps extends DatasetSaveDialogSlotProps {
  /** Saved with the item when the chat runs with a request context. */
  requestContext?: Record<string, unknown>;
}

/** The chat's "Save to Dataset" dialog, saving to the Mastra server's datasets. */
export function StudioDatasetSaveDialog({
  open,
  onOpenChange,
  initialInput,
  initialGroundTruth,
  requestContext,
}: StudioDatasetSaveDialogProps) {
  const { addItem } = useDatasetMutations();

  return (
    <DatasetSaveDialog open={open} onOpenChange={onOpenChange} pending={addItem.isPending}>
      <StudioDatasetSaveDialogPart
        initialInput={initialInput}
        initialGroundTruth={initialGroundTruth}
        onSave={item => addItem.mutateAsync({ ...item, ...(requestContext ? { requestContext } : {}) })}
      />
    </DatasetSaveDialog>
  );
}

type StudioDatasetSaveDialogPartProps = Omit<DatasetSaveDialogFormProps, 'datasets'>;

/** Mounts with the open dialog, so the datasets load only once it is opened. */
function StudioDatasetSaveDialogPart(props: StudioDatasetSaveDialogPartProps) {
  const { data, isPending, error, refetch, isRefetching } = useDatasets();

  if (isPending) return <DatasetSaveDialog.Skeleton />;
  if (error && !data) return <DatasetSaveDialog.Error onRetry={() => void refetch()} retrying={isRefetching} />;
  if (!data || data.datasets.length === 0) return <DatasetSaveDialog.Empty />;

  return <DatasetSaveDialog.Form datasets={data.datasets} {...props} />;
}
