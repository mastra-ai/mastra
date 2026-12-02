import { useDatasetMutations, useDatasets } from '@mastra/react/hooks/datasets';
import { SaveAsDatasetItemDialog } from '../save-as-dataset-item-dialog';
import type { SaveAsDatasetItemDialogProps } from '../save-as-dataset-item-dialog';
import { useLinkComponent } from '@/lib/framework';
import { toast } from '@/utils/toast';

/*
 * The save-as dialog composed the way Studio composes it: the Studio data hooks, through the Mastra client,
 * feed the dialog, which never fetches itself.
 */

export type StudioSaveAsDatasetItemDialogProps = Omit<SaveAsDatasetItemDialogProps, 'picker' | 'onAdd'>;

export function StudioSaveAsDatasetItemDialog(props: StudioSaveAsDatasetItemDialogProps) {
  const datasets = useDatasets();
  const { addItem } = useDatasetMutations();
  const { navigate, paths } = useLinkComponent();

  const picker = (() => {
    if (datasets.error) return <SaveAsDatasetItemDialog.DatasetPickerError onRetry={() => void datasets.refetch()} />;
    if (datasets.isLoading || !datasets.data) return <SaveAsDatasetItemDialog.DatasetPickerSkeleton />;
    return <SaveAsDatasetItemDialog.DatasetPicker datasets={datasets.data.datasets} />;
  })();

  return (
    <SaveAsDatasetItemDialog
      {...props}
      picker={picker}
      onAdd={async (datasetId, item) => {
        const added = await addItem.mutateAsync({ datasetId, ...item });
        const dataset = datasets.data?.datasets.find(candidate => candidate.id === datasetId);
        // Opens the dataset with the new item's drawer; apps without that route return ''.
        const itemHref = paths.datasetItemLink(datasetId, added.id);
        toast.success(`Added to "${dataset?.name ?? datasetId}"`, {
          action: itemHref ? { label: 'Go to dataset', onClick: () => navigate(itemHref) } : undefined,
        });
      }}
    />
  );
}
