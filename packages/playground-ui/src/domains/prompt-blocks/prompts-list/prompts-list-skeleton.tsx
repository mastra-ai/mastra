import { PROMPTS_LIST_COLUMNS } from './prompts-list-columns';
import { DataListSkeleton } from '@/ds/components/DataList';

const HEADERS = [
  'Name',
  'Description',
  { label: 'Has Draft', align: 'center' },
  { label: 'Is Published', align: 'center' },
  'Updated',
] as const;

/** The list's place while the host loads the first page: the same columns and labels over loading rows. */
export function PromptsListSkeleton() {
  return <DataListSkeleton label="Loading prompt blocks" columns={PROMPTS_LIST_COLUMNS} headers={HEADERS} />;
}
