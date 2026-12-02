import { useDataset, useDatasetMutations, useDatasets } from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { AddDatasetItemDialog } from '../add-dataset-item-dialog';
import type { AddDatasetItemDialogProps, AddDatasetItemInitialValues } from '../add-dataset-item-dialog';
import type { CreateDatasetDialogRenderProps } from '../save-as-dataset-item-dialog';
import { useTargetAgentTools } from '@/domains/datasets/hooks/use-target-agent-tools';
import { useLinkComponent } from '@/lib/framework';
import { toast } from '@/lib/toast';

/*
 * The add-item dialog composed the way Studio composes it: the Studio data hooks, through the Mastra client,
 * feed the dialog, which never fetches itself. Specs that check the whole flow render it against MSW.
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
