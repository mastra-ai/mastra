import { ExperimentsListHeader } from './experiments-list-header';
import { ExperimentsListRoot } from './experiments-list-root';
import type { ExperimentsListProps } from './experiments-list-root';
import { DataList } from '@/ds/components/DataList';

export type ExperimentsListSkeletonProps = Pick<ExperimentsListProps, 'sort' | 'onSortChange' | 'showUsage'>;

const CENTERED = { align: 'center' } as const;

/** What ran and its status, then the centered figures. */
function loadingColumns(showUsage: boolean) {
  return [{}, {}, {}, {}, {}, ...Array.from({ length: showUsage ? 8 : 5 }, () => CENTERED)];
}

/** The list's place while the host loads the first page: the real header over loading rows. */
export function ExperimentsListSkeleton({ showUsage = false, sort, onSortChange }: ExperimentsListSkeletonProps) {
  return (
    <div className="h-full min-h-0">
      <ExperimentsListRoot experiments={[]} showUsage={showUsage} sort={sort} onSortChange={onSortChange}>
        <DataList.LoadingHeader>
          <ExperimentsListHeader />
        </DataList.LoadingHeader>
        <DataList.LoadingRows label="Loading experiments" columns={loadingColumns(showUsage)} />
      </ExperimentsListRoot>
    </div>
  );
}
