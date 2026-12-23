import type { DatasetRecord } from '@mastra/client-js';
import { DatasetsListTagsCell } from './datasets-list-tags-cell';
import { DataList } from '@/ds/components/DataList';
import { formatDate } from '@/utils/date-format';

export function DatasetCells({ dataset }: { dataset: DatasetRecord }) {
  return (
    <>
      <DataList.NameCell>{dataset.name}</DataList.NameCell>
      <DatasetsListTagsCell tags={dataset.tags} />
      <DataList.TextCell>v{dataset.version ?? 1}</DataList.TextCell>
      <DataList.TextCell>{formatDate(dataset.updatedAt, 'date-time') ?? '—'}</DataList.TextCell>
    </>
  );
}
