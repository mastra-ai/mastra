import { DATASETS_LIST_COLUMNS } from './helpers';
import { DataListSkeleton } from '@/ds/components/DataList';

/** The list's place while the host loads the first page: the same columns, skeleton rows. */
export function DatasetsListSkeleton() {
  return (
    <div role="status" aria-label="Loading datasets" className="h-full min-h-0">
      <DataListSkeleton columns={DATASETS_LIST_COLUMNS} />
    </div>
  );
}
