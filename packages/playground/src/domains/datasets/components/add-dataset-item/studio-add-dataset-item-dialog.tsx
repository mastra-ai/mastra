import { AddDatasetItemDialog, useTargetAgentTools } from '@mastra/playground-ui/domains/datasets';
import type {
  AddDatasetItemDialogProps,
  AddDatasetItemInitialValues,
  CreateDatasetDialogRenderProps,
} from '@mastra/playground-ui/domains/datasets';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useDataset, useDatasetMutations, useDatasets } from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import type { ReactNode } from 'react';

/**
 * Studio's add-item dialog: it loads the target dataset (or the datasets to pick from) and its agents' tools,
 * and adds the item through the Mastra client. The dialog itself never fetches.
 */

export type StudioAddDatasetItemDialogProps = AddDatasetItemInitialValues &
  Pick<AddDatasetItemDialogProps, 'open' | 'onOpenChange' | 'source'> & {
    /** The dataset to add to. Without it, the dialog asks which dataset. */
    datasetId?: string;
    onSuccess?: () => void;
    renderCreateDatasetDialog?: (props: CreateDatasetDialogRenderProps) => ReactNode;
  };

export function StudioAddDatasetItemDialog({
  datasetId,
  open,
  onOpenChange,
  source,
  onSuccess,
  renderCreateDatasetDialog,
  ...initialValues
}: StudioAddDatasetItemDialogProps) {
  const [pickedDatasetId, setPickedDatasetId] = useState('');
  const [isCreateDatasetOpen, setIsCreateDatasetOpen] = useState(false);
  const targetDatasetId = datasetId ?? pickedDatasetId;
  const { data: targetDataset } = useDataset({
    datasetId: targetDatasetId,
    queryOptions: { enabled: Boolean(targetDatasetId) },
  });
  const datasets = useDatasets({ queryOptions: { enabled: !datasetId } });
  const tools = useTargetAgentTools(
    targetDataset ? { targetType: targetDataset.targetType, targetIds: targetDataset.targetIds } : undefined,
  );
  const { addItem } = useDatasetMutations();
  const { navigate, paths } = useLinkComponent();

  const pickedDataset = datasets.data?.datasets.find(dataset => dataset.id === pickedDatasetId);
  const hasTarget = datasetId !== undefined || pickedDataset !== undefined;

  const picker = (() => {
    if (datasetId !== undefined) return undefined;
    const onCreateDataset = renderCreateDatasetDialog ? () => setIsCreateDatasetOpen(true) : undefined;
    // A failed list keeps creating a dataset on offer: it does not need the list.
    if (datasets.error) {
      return (
        <AddDatasetItemDialog.DatasetPickerError
          onRetry={() => void datasets.refetch()}
          onCreateDataset={onCreateDataset}
        />
      );
    }
    // A just-created dataset is picked before the refetch lists it.
    if (datasets.isLoading || !datasets.data || (pickedDatasetId && !pickedDataset)) {
      return <AddDatasetItemDialog.DatasetPickerSkeleton />;
    }
    return (
      <AddDatasetItemDialog.DatasetPicker
        datasets={datasets.data.datasets}
        value={pickedDatasetId}
        onValueChange={setPickedDatasetId}
        onCreateDataset={onCreateDataset}
      />
    );
  })();

  return (
    <AddDatasetItemDialog
      open={open}
      onOpenChange={next => {
        onOpenChange(next);
        if (!next) setPickedDatasetId('');
      }}
      target={
        hasTarget ? { requestContextSchema: targetDataset?.requestContextSchema, toolNames: tools.data } : undefined
      }
      picker={picker}
      initialValues={initialValues}
      source={source}
      onAdd={async params => {
        const item = await addItem.mutateAsync({ datasetId: targetDatasetId, ...params });
        if (pickedDataset) {
          // Opens the dataset with the new item's drawer; apps without that route return ''.
          const itemHref = paths.datasetItemLink(pickedDataset.id, item.id);
          toast.success(`Added to ${pickedDataset.name}`, {
            action: itemHref ? { label: 'Go to dataset', onClick: () => navigate(itemHref) } : undefined,
          });
        } else {
          toast.success('Item added successfully');
        }
        onSuccess?.();
      }}
    >
      {renderCreateDatasetDialog?.({
        open: isCreateDatasetOpen,
        onOpenChange: setIsCreateDatasetOpen,
        onSuccess: setPickedDatasetId,
      })}
    </AddDatasetItemDialog>
  );
}
