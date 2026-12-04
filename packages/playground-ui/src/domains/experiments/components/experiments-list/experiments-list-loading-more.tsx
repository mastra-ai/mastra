import { DataList } from '@/ds/components/DataList';

/** Under the rows while the host loads the next page: the same loading rows as `DataList.NextPageLoading`. */
export function ExperimentsListLoadingMore() {
  return <DataList.LoadingRows label="Loading more experiments" rows={3} />;
}
