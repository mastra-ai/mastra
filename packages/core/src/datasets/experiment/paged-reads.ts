import type { DatasetsStorage } from '../../storage/domains/datasets/base.js';
import type { DatasetItem } from '../../storage/types.js';

/**
 * Page size for the experiment runner's dataset item reads. Each page is one storage call, so a
 * remote store (one HTTP request per call) gets bounded requests and responses however large the
 * dataset is.
 */
export const EXPERIMENT_READ_PAGE_SIZE = 250;

/**
 * Every item of a dataset at a pinned version, in `getItemsByVersion` order, read in pages. The set
 * at a pinned version never changes (newer writes get a newer version, purges only scrub content),
 * so offset pages over it are stable.
 */
export async function listItemsAtVersion(
  store: DatasetsStorage,
  datasetId: string,
  version: number,
): Promise<DatasetItem[]> {
  const items: DatasetItem[] = [];
  for (let page = 0; ; page++) {
    const { items: pageItems, pagination } = await store.listItems({
      datasetId,
      version,
      pagination: { page, perPage: EXPERIMENT_READ_PAGE_SIZE },
    });
    items.push(...pageItems);
    if (!pagination.hasMore || pageItems.length === 0) return items;
  }
}
