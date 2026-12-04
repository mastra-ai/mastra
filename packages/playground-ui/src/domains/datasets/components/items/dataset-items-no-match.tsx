import { DataList } from '@/ds/components/DataList';

/** Under the header when a search matches no item. */
export function DatasetItemsNoMatch() {
  return <DataList.NoMatch message="No items match your search" />;
}
