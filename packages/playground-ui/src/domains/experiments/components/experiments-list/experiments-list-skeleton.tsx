import { ExperimentsListHeader } from './experiments-list-header';
import { ExperimentsListRoot } from './experiments-list-root';
import type { ExperimentsListProps } from './experiments-list-root';
import { DataList } from '@/ds/components/DataList';

export type ExperimentsListSkeletonProps = Pick<ExperimentsListProps, 'sort' | 'onSortChange' | 'showUsage'>;

/** The list's place while the host loads the first page: the real header over loading rows. */
export function ExperimentsListSkeleton({ showUsage = false, sort, onSortChange }: ExperimentsListSkeletonProps) {
  return (
    <div className="h-full min-h-0">
      <ExperimentsListRoot experiments={[]} showUsage={showUsage} sort={sort} onSortChange={onSortChange}>
        <ExperimentsListHeader />
        <DataList.LoadingRows label="Loading experiments" />
      </ExperimentsListRoot>
    </div>
  );
}
