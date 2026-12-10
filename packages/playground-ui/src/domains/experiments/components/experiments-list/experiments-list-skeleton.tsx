import { ExperimentsListHeader } from './experiments-list-header';
import { ExperimentsListRoot } from './experiments-list-root';
import type { ExperimentsListProps } from './experiments-list-root';
import { DataList } from '@/ds/components/DataList';

export type ExperimentsListSkeletonProps = Pick<ExperimentsListProps, 'sort' | 'onSortChange' | 'showUsage'>;

const CENTERED = { align: 'center' } as const;

/** The header's columns: what ran and its status, the centered figures, then the date and the row actions. */
function loadingColumns(showUsage: boolean) {
  const figures = [
    CENTERED,
    CENTERED,
    CENTERED,
    CENTERED,
    ...(showUsage ? [CENTERED, CENTERED, CENTERED] : []),
    CENTERED,
  ];
  return [{}, {}, {}, {}, {}, ...figures, {}, {}];
}

/** The list's place while the host loads the first page: the real header over loading rows. */
export function ExperimentsListSkeleton({ showUsage = false, sort, onSortChange }: ExperimentsListSkeletonProps) {
  return (
    <div className="h-full min-h-0">
      <ExperimentsListRoot experiments={[]} showUsage={showUsage} sort={sort} onSortChange={onSortChange}>
        <ExperimentsListHeader />
        <DataList.LoadingRows label="Loading experiments" columns={loadingColumns(showUsage)} />
      </ExperimentsListRoot>
    </div>
  );
}
