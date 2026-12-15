import { DatasetItemPanel } from '@mastra/playground-ui/domains/datasets';
import { is404NotFoundError } from '@mastra/playground-ui/utils/errors';
import { useDatasetItem, useDatasetMutations } from '@mastra/react/hooks/datasets';

interface ComparisonDatasetItemPanelProps {
  datasetId: string;
  /** Item opened from a comparison row; `undefined` closes the panel. */
  itemId?: string;
  onClose: () => void;
}

/** The open item's body: it loads the item and picks the panel's state. */
function ComparisonItemBody({ datasetId, itemId }: { datasetId: string; itemId: string }) {
  const { data: item, isPending, error, refetch } = useDatasetItem({ datasetId, itemId });
  const { updateItem, deleteItem } = useDatasetMutations();

  if (isPending) return <DatasetItemPanel.Loading />;
  if (error && !item && !is404NotFoundError(error)) return <DatasetItemPanel.Error onRetry={() => void refetch()} />;
  if (!item) return <DatasetItemPanel.NotFound>Dataset item "{itemId}" not found.</DatasetItemPanel.NotFound>;
  // Comparison rows aren't a navigable item list, so previous/next stay disabled.
  return (
    <DatasetItemPanel.Item
      key={item.id}
      item={item}
      onUpdate={async changes => {
        await updateItem.mutateAsync({ datasetId, itemId, ...changes });
      }}
      onDelete={async () => {
        await deleteItem.mutateAsync({ datasetId, itemId });
      }}
    />
  );
}

/**
 * The dataset item behind a comparison row, in the same side panel as on the dataset page.
 * It stays mounted while closed so it animates in and out.
 */
export function ComparisonDatasetItemPanel({ datasetId, itemId, onClose }: ComparisonDatasetItemPanelProps) {
  return (
    <DatasetItemPanel itemId={itemId} onClose={onClose}>
      {itemId && <ComparisonItemBody datasetId={datasetId} itemId={itemId} />}
    </DatasetItemPanel>
  );
}
