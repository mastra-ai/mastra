import { useDatasetMutations, useDatasets } from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { SaveAsDatasetItemDialog } from '../save-as-dataset-item-dialog';
import type { CreateDatasetDialogRenderProps, SaveAsDatasetItemDialogProps } from '../save-as-dataset-item-dialog';
import { useLinkComponent } from '@/lib/framework';
import { toast } from '@/utils/toast';

/**
 * The save-as dialog composed the way Studio composes it: the Studio data hooks, through the Mastra client,
 * feed the dialog, which never fetches itself.
 */

export type StudioSaveAsDatasetItemDialogProps = Omit<
  SaveAsDatasetItemDialogProps,
  'picker' | 'datasetId' | 'onAdd' | 'children'
> & {
  /** Offers "Create dataset" in the picker; the new dataset is picked once created. */
  renderCreateDatasetDialog?: (props: CreateDatasetDialogRenderProps) => ReactNode;
};

export function StudioSaveAsDatasetItemDialog({
  renderCreateDatasetDialog,
  onClose,
  ...props
}: StudioSaveAsDatasetItemDialogProps) {
  const [pickedDatasetId, setPickedDatasetId] = useState('');
  const [isCreateDatasetOpen, setIsCreateDatasetOpen] = useState(false);
  const datasets = useDatasets();
  const { addItem } = useDatasetMutations();
  const { navigate, paths } = useLinkComponent();
  // Only a listed dataset is a destination: a pick that left the list (deleted elsewhere, or just created and
  // not yet listed) waits for the list, and the user can pick again meanwhile.
  const pickedDataset = datasets.data?.datasets.find(dataset => dataset.id === pickedDatasetId);
  const onCreateDataset = renderCreateDatasetDialog ? () => setIsCreateDatasetOpen(true) : undefined;

  const picker = (() => {
    if (datasets.isPending) return <SaveAsDatasetItemDialog.DatasetPickerSkeleton />;
    if (datasets.error && !datasets.data) {
      return (
        <SaveAsDatasetItemDialog.DatasetPickerError
          onRetry={() => void datasets.refetch()}
          onCreateDataset={onCreateDataset}
        />
      );
    }
    if (!datasets.data) return null;
    return (
      <SaveAsDatasetItemDialog.DatasetPicker
        datasets={datasets.data.datasets}
        value={pickedDatasetId}
        onValueChange={setPickedDatasetId}
        onCreateDataset={onCreateDataset}
      />
    );
  })();

  return (
    <SaveAsDatasetItemDialog
      {...props}
      onClose={() => {
        setPickedDatasetId('');
        onClose();
      }}
      picker={picker}
      datasetId={pickedDataset?.id}
      onAdd={async (datasetId, item) => {
        const added = await addItem.mutateAsync({ datasetId, ...item });
        // Opens the dataset with the new item's drawer; apps without that route return ''.
        const itemHref = paths.datasetItemLink(datasetId, added.id);
        toast.success(`Added to "${pickedDataset?.name ?? datasetId}"`, {
          action: itemHref ? { label: 'Go to dataset', onClick: () => navigate(itemHref) } : undefined,
        });
      }}
    >
      {renderCreateDatasetDialog?.({
        open: isCreateDatasetOpen,
        onOpenChange: setIsCreateDatasetOpen,
        onSuccess: setPickedDatasetId,
      })}
    </SaveAsDatasetItemDialog>
  );
}
