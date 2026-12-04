import { DataList } from '@/ds/components/DataList';

export type TracesListLoadingMoreProps = {
  /** Announced to assistive tech, e.g. `Loading more traces`. */
  label: string;
};

/** Under the rows while the host loads the next page: the same loading rows as the first load. */
export function TracesListLoadingMore({ label }: TracesListLoadingMoreProps) {
  return <DataList.LoadingRows label={label} rows={3} />;
}
