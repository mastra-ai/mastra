import {
  DatasetItemPanel,
  DatasetItemSidePanel as SharedDatasetItemSidePanel,
  useDatasetItemPanel,
} from '@mastra/playground-ui/domains/datasets';
import { is404NotFoundError } from '@mastra/playground-ui/utils/errors';
import { useDatasetItem, useDatasetMutations } from '@mastra/react/hooks/datasets';
import { RouteSidePanel, useSelectedItemSidePanel } from '@/lib/route-side-panel';

/**
 * The open item's body. The listed item when the list has it; otherwise (a deep link beyond the loaded pages)
 * the item loaded by id.
 */
function OpenItemBody({ itemId }: { itemId: string }) {
  const { datasetId, items, goToPreviousItem, goToNextItem } = useDatasetItemPanel();
  const listItem = items.find(item => item.id === itemId);
  const fetched = useDatasetItem({ datasetId, itemId, queryOptions: { enabled: !listItem } });
  const { updateItem, deleteItem } = useDatasetMutations();
  const item = listItem ?? fetched.data;

  if (item) {
    return (
      <DatasetItemPanel.Item
        key={item.id}
        item={item}
        onPrevious={goToPreviousItem}
        onNext={goToNextItem}
        onUpdate={async changes => {
          await updateItem.mutateAsync({ datasetId, itemId, ...changes });
        }}
        onDelete={async () => {
          await deleteItem.mutateAsync({ datasetId, itemId });
        }}
      />
    );
  }
  if (fetched.isPending) return <DatasetItemPanel.Loading />;
  if (fetched.error && !is404NotFoundError(fetched.error)) {
    return <DatasetItemPanel.Error onRetry={() => void fetched.refetch()} />;
  }
  return <DatasetItemPanel.NotFound>No loaded item "{itemId}".</DatasetItemPanel.NotFound>;
}

/** Puts the dataset item panel in the Studio frame's route side panel. */
export function DatasetItemSidePanel() {
  const { currentItemId, close } = useDatasetItemPanel();
  useSelectedItemSidePanel(currentItemId, close);
  return (
    <SharedDatasetItemSidePanel renderInline={panel => <RouteSidePanel owner="dataset-item">{panel}</RouteSidePanel>}>
      {currentItemId && <OpenItemBody itemId={currentItemId} />}
    </SharedDatasetItemSidePanel>
  );
}
