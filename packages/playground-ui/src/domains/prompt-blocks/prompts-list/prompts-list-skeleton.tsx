import { PROMPTS_LIST_COLUMNS } from './prompts-list-columns';
import { PromptsListHeader } from './prompts-list-header';
import type { PromptsListHeaderProps } from './prompts-list-header';
import { DataList } from '@/ds/components/DataList';

const CENTERED = { align: 'center' } as const;
const LOADING_COLUMNS = [{}, {}, CENTERED, CENTERED];

/** The list's place while the host loads the first page: the real header over loading rows. */
export function PromptsListSkeleton({ updatedSort, onSortChange }: PromptsListHeaderProps) {
  return (
    <DataList columns={PROMPTS_LIST_COLUMNS}>
      <DataList.LoadingHeader>
        <PromptsListHeader updatedSort={updatedSort} onSortChange={onSortChange} />
      </DataList.LoadingHeader>
      <DataList.LoadingRows label="Loading prompt blocks" columns={LOADING_COLUMNS} />
    </DataList>
  );
}
