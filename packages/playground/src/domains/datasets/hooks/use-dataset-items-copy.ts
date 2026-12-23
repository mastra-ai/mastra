import type { DatasetItem, DatasetRecord } from '@mastra/client-js';
import { copyOfItem } from '@mastra/playground-ui/domains/datasets';
import type { NewDatasetFields, OnDatasetCopyProgress } from '@mastra/playground-ui/domains/datasets';
import { useMastraClient } from '@mastra/react';
import { useDatasetMutations } from '@mastra/react/hooks/datasets';

const PER_PAGE = 100;

/**
 * Copies dataset items for the copy dialogs, one request per item so the dialogs can show the progress:
 * into an existing dataset, into a new one, or a whole dataset into its duplicate. Studio's actions for
 * `AddItemsToDatasetDialog`, `CreateDatasetFromItemsDialog` and `DuplicateDatasetDialog`.
 */
export function useDatasetItemsCopy() {
  const client = useMastraClient();
  const { createDataset, addItem } = useDatasetMutations();

  const copyItems = async (datasetId: string, items: DatasetItem[], onProgress: OnDatasetCopyProgress) => {
    onProgress({ phase: 'copying', current: 0, total: items.length });
    for (const [index, item] of items.entries()) {
      await addItem.mutateAsync({ datasetId, ...copyOfItem(item) });
      onProgress({ phase: 'copying', current: index + 1, total: items.length });
    }
  };

  const listAllItems = async (datasetId: string, onProgress: OnDatasetCopyProgress) => {
    const items: DatasetItem[] = [];
    for (let page = 0; ; page++) {
      const response = await client.listDatasetItems(datasetId, { page, perPage: PER_PAGE });
      items.push(...response.items);
      const total = response.pagination.total;
      onProgress({ phase: 'listing', current: items.length, total });
      if (response.items.length === 0 || !response.pagination.hasMore) return items;
    }
  };

  const createFromItems = async (fields: NewDatasetFields, items: DatasetItem[], onProgress: OnDatasetCopyProgress) => {
    onProgress({ phase: 'creating', current: 0, total: items.length });
    const dataset = await createDataset.mutateAsync(fields);
    await copyItems(dataset.id, items, onProgress);
    return dataset;
  };

  const duplicate = async (
    source: Pick<DatasetRecord, 'id' | 'targetType'>,
    fields: NewDatasetFields,
    onProgress: OnDatasetCopyProgress,
  ) => {
    const items = await listAllItems(source.id, onProgress);
    onProgress({ phase: 'creating', current: 0, total: items.length });
    // The copy evaluates the same target as its source.
    const dataset = await createDataset.mutateAsync({ ...fields, targetType: source.targetType ?? undefined });
    await copyItems(dataset.id, items, onProgress);
    return dataset;
  };

  return { copyItems, createFromItems, duplicate };
}
