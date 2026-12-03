import { SaveAsDatasetItemDialog } from '@mastra/playground-ui/domains/datasets';
import type { SaveAsDatasetItemDialogProps } from '@mastra/playground-ui/domains/datasets';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { toast } from '@mastra/playground-ui/utils/toast';
import { useDatasetMutations, useDatasets } from '@mastra/react/hooks/datasets';

/** Studio's save-as dialog: it lists the datasets to pick from and adds the item through the Mastra client. */

export type StudioSaveAsDatasetItemDialogProps = Omit<SaveAsDatasetItemDialogProps, 'picker' | 'onAdd'>;

export function StudioSaveAsDatasetItemDialog(props: StudioSaveAsDatasetItemDialogProps) {
  const datasets = useDatasets();
  const { addItem } = useDatasetMutations();
  const { navigate, paths } = useLinkComponent();

  const picker = (() => {
    if (datasets.isPending) return <SaveAsDatasetItemDialog.DatasetPickerSkeleton />;
    if (datasets.error && !datasets.data) {
      return <SaveAsDatasetItemDialog.DatasetPickerError onRetry={() => void datasets.refetch()} />;
    }
    if (!datasets.data) return null;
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
