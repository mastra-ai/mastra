import { PROMPTS_LIST_COLUMNS } from './prompts-list-columns';
import { DataListSkeleton } from '@/ds/components/DataList';

/** The list's place while the host loads the first page: the same columns, skeleton rows. */
export function PromptsListSkeleton() {
  return (
    <div role="status" aria-label="Loading prompt blocks" className="h-full min-h-0">
      <DataListSkeleton columns={PROMPTS_LIST_COLUMNS} />
    </div>
  );
}
