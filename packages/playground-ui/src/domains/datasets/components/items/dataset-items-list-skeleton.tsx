import { COLUMNS, datasetItemsGridColumns } from './dataset-items-columns';
import { DataListSkeleton } from '@/ds/components/DataList';

/** The list's place while the host loads the items: the same columns and labels over loading rows. */
export function DatasetItemsListSkeleton() {
  return (
    <DataListSkeleton
      label="Loading items"
      columns={datasetItemsGridColumns(false)}
      headers={COLUMNS.map(column => column.label)}
      fit="container"
    />
  );
}
