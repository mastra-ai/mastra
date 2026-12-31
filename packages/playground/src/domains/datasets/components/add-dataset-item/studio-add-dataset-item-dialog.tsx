import type { DatasetRecord } from '@mastra/client-js';
import { AddDatasetItemDialog } from '@mastra/playground-ui/domains/datasets';
import type {
  AddDatasetItemDialogProps,
  AddDatasetItemInitialValues,
  CreateDatasetDialogRenderProps,
} from '@mastra/playground-ui/domains/datasets';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useDataset, useDatasetMutations, useAllDatasets } from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTargetAgentTools } from '../../hooks/use-target-agent-tools';

/**
 * Studio's add-item dialog: it loads the target dataset (or the datasets to pick from) and its agents' tools,
 * and adds the item through the Mastra client. The dialog itself never fetches.
 */

/** The datasets to pick from, with the picked one first when the list lacks it (just created, or not listed). */
function withPickedDataset(datasets: DatasetRecord[], picked: DatasetRecord | undefined): DatasetRecord[] {
  if (!picked || datasets.some(dataset => dataset.id === picked.id)) return datasets;
  return [picked, ...datasets];
}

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
  const datasets = useAllDatasets({ enabled: !datasetId });
  const toolNames = useTargetAgentTools(
    targetDataset ? { targetType: targetDataset.targetType, targetIds: targetDataset.targetIds } : undefined,
  );
  const { addItem } = useDatasetMutations();
  const { navigate, paths } = useLinkComponent();

  // The picked dataset is also loaded by id: a dataset just created is a target before the list shows it, and
  // even when the list fails to load. The route answers `null` for a missing dataset.
  const listedDataset = datasets.data?.find(dataset => dataset.id === pickedDatasetId);
  const loadedDataset = targetDataset ?? undefined;
  const pickedDataset = datasetId === undefined ? (listedDataset ?? loadedDataset) : undefined;
  const hasTarget = datasetId !== undefined || pickedDataset !== undefined;

  const picker = (() => {
    if (datasetId !== undefined) return undefined;
    const onCreateDataset = renderCreateDatasetDialog ? () => setIsCreateDatasetOpen(true) : undefined;
    const pickerOf = (listed: DatasetRecord[]) => (
      <AddDatasetItemDialog.DatasetPicker
        datasets={withPickedDataset(listed, pickedDataset)}
        value={pickedDatasetId}
        onValueChange={setPickedDatasetId}
        onCreateDataset={onCreateDataset}
      />
    );
    if (datasets.isPending) return <AddDatasetItemDialog.DatasetPickerSkeleton />;
    if (datasets.error && !datasets.data) {
      // The dataset just created stays picked; creating another one doesn't need the list either.
      if (pickedDataset) return pickerOf([]);
      return (
        <AddDatasetItemDialog.DatasetPickerError
          onRetry={() => void datasets.refetch()}
          onCreateDataset={onCreateDataset}
        />
      );
    }
    if (!datasets.data) return null;
    // A later page that failed leaves the loaded datasets pickable, with a retry for the others.
    return (
      <>
        {pickerOf(datasets.data)}
        {datasets.error && <AddDatasetItemDialog.DatasetPickerIncomplete onRetry={() => void datasets.refetch()} />}
      </>
    );
  })();

  return (
    <AddDatasetItemDialog
      open={open}
      onOpenChange={next => {
        onOpenChange(next);
        if (!next) setPickedDatasetId('');
      }}
      target={hasTarget ? { requestContextSchema: targetDataset?.requestContextSchema, toolNames } : undefined}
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
