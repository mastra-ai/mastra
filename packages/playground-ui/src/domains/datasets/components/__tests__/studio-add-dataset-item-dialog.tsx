import type { DatasetRecord } from '@mastra/client-js';
import { useAgents } from '@mastra/react/hooks/agents';
import { useDataset, useDatasetMutations, useDatasets } from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { AddDatasetItemDialog } from '../add-dataset-item-dialog';
import type { AddDatasetItemDialogProps, AddDatasetItemInitialValues } from '../add-dataset-item-dialog';
import type { CreateDatasetDialogRenderProps } from '../save-as-dataset-item-dialog';
import { agentToolNames, targetAgentIds } from '@/domains/datasets/utils/target-agent-tools';
import { useLinkComponent } from '@/lib/framework';
import { toast } from '@/lib/toast';

/*
 * The add-item dialog composed the way Studio composes it: the Studio data hooks, through the Mastra client,
 * feed the dialog, which never fetches itself. Specs that check the whole flow render it against MSW.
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
  const datasets = useDatasets({ queryOptions: { enabled: !datasetId } });
  const agentIds = targetDataset ? targetAgentIds(targetDataset) : undefined;
  const agents = useAgents({ queryOptions: { enabled: agentIds !== undefined } });
  const toolNames = agentIds && agents.data ? agentToolNames(agentIds, agents.data) : [];
  const { addItem } = useDatasetMutations();
  const { navigate, paths } = useLinkComponent();

  // The picked dataset is also loaded by id: a dataset just created is a target before the list shows it, and
  // even when the list fails to load. The route answers `null` for a missing dataset.
  const listedDataset = datasets.data?.datasets.find(dataset => dataset.id === pickedDatasetId);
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
    return pickerOf(datasets.data.datasets);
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
