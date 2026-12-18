import { DatasetsListHeader } from './datasets-list-header';
import { DatasetsListRoot } from './datasets-list-root';
import type { DatasetsListProps } from './datasets-list-root';
import { DataList } from '@/ds/components/DataList';

export type DatasetsListSkeletonProps = Pick<DatasetsListProps, 'sort' | 'onSortChange'>;

/** The list's place while the host loads the first page: the real header over loading rows. */
export function DatasetsListSkeleton({ sort, onSortChange }: DatasetsListSkeletonProps) {
  return (
    <div className="h-full min-h-0">
      <DatasetsListRoot datasets={[]} sort={sort} onSortChange={onSortChange}>
        <DataList.LoadingHeader>
          <DatasetsListHeader />
        </DataList.LoadingHeader>
        <DataList.LoadingRows label="Loading datasets" />
      </DatasetsListRoot>
    </div>
  );
}
