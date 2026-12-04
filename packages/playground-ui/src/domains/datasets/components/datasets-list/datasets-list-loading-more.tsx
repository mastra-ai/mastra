import { DataList } from '@/ds/components/DataList';

/** Under the rows while the host loads the next page: the same loading rows as `DataList.NextPageLoading`. */
export function DatasetsListLoadingMore() {
  return <DataList.LoadingRows label="Loading more datasets" rows={3} />;
}
