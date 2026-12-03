import { SaveAsDatasetItemDialog } from '@mastra/playground-ui/domains/datasets';
import type {
  CreateDatasetDialogRenderProps,
  SaveAsDatasetItemDialogProps,
} from '@mastra/playground-ui/domains/datasets';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useDatasetMutations, useAllDatasets } from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import type { ReactNode } from 'react';

export type StudioSaveAsDatasetItemDialogProps = Omit<
  SaveAsDatasetItemDialogProps,
  'picker' | 'datasetId' | 'onAdd' | 'children'
> & {
  /** Offers "Create dataset" in the picker; the new dataset is picked once created. */
  renderCreateDatasetDialog?: (props: CreateDatasetDialogRenderProps) => ReactNode;
};

/**
 * Studio's save-as dialog: it lists the datasets to pick from, keeps the pick, and adds the item through
 * the Mastra client.
 */
export function StudioSaveAsDatasetItemDialog({
  renderCreateDatasetDialog,
  onClose,
  ...props
}: StudioSaveAsDatasetItemDialogProps) {
  const [pickedDatasetId, setPickedDatasetId] = useState('');
  const [isCreateDatasetOpen, setIsCreateDatasetOpen] = useState(false);
  const datasets = useAllDatasets();
  const { addItem } = useDatasetMutations();
  const { navigate, paths } = useLinkComponent();
  // Only a listed dataset is a destination: a pick that left the list (deleted elsewhere, or just created and
  // not yet listed) waits for the list, and the user can pick again meanwhile.
  const pickedDataset = datasets.data?.find(dataset => dataset.id === pickedDatasetId);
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
    // A later page that failed leaves the loaded datasets pickable, with a retry for the others.
    return (
      <>
        <SaveAsDatasetItemDialog.DatasetPicker
          datasets={datasets.data}
          value={pickedDatasetId}
          onValueChange={setPickedDatasetId}
          onCreateDataset={onCreateDataset}
        />
        {datasets.error && <SaveAsDatasetItemDialog.DatasetPickerIncomplete onRetry={() => void datasets.refetch()} />}
      </>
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
