import { datasetItemsGridColumns } from './dataset-items-columns';
import { DatasetItemsHeaderCells } from './dataset-items-header-cells';
import type { DatasetItemsHeaderCellsProps } from './dataset-items-header-cells';
import { DataList } from '@/ds/components/DataList';

/** The list's place while the host loads the items: the real header over loading rows. */
export function DatasetItemsListSkeleton({ sort, onSortChange }: DatasetItemsHeaderCellsProps) {
  return (
    <DataList columns={datasetItemsGridColumns(false)} fit="container">
      <DataList.LoadingHeader>
        <DataList.Top>
          <DatasetItemsHeaderCells sort={sort} onSortChange={onSortChange} />
        </DataList.Top>
      </DataList.LoadingHeader>
      <DataList.LoadingRows label="Loading items" />
    </DataList>
  );
}
