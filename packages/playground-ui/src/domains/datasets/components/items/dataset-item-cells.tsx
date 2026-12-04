import type { DatasetItem } from '@mastra/client-js';
import { z } from 'zod';
import { DataList } from '@/ds/components/DataList';
import { Txt } from '@/ds/components/Txt';
import { formatDate } from '@/utils/date-format';

export function DatasetItemCells({ item }: { item: DatasetItem }) {
  return (
    <>
      <DataList.IdCell id={item.id} />
      <DataList.TextCell font="mono">{truncateValue(item.input, 150)}</DataList.TextCell>
      <DataList.TextCell font="mono">{item.groundTruth ? truncateValue(item.groundTruth, 150) : '-'}</DataList.TextCell>
      <DataList.Cell className="min-w-0">
        {item.expectedTrajectory ? (
          <Txt as="span" variant="body-sm" tone="muted">
            {formatExpectedTrajectory(item.expectedTrajectory)}
          </Txt>
        ) : (
          <span className="text-muted-foreground">—</span>
        )}
      </DataList.Cell>
      <DataList.Cell className="min-w-0">
        <Txt as="span" variant="body-sm" tone="faint" className="block truncate">
          {formatDate(new Date(item.createdAt), 'date-time')}
        </Txt>
      </DataList.Cell>
    </>
  );
}

function truncateValue(value: DatasetItem['input'] | DatasetItem['groundTruth'], maxLength = 100): string {
  if (value === undefined || value === null) return '-';
  const parsedString = z.string().safeParse(value);
  const str = parsedString.success ? parsedString.data : JSON.stringify(value);
  if (!str || str.length <= maxLength) return str || '-';
  return str.slice(0, maxLength) + '...';
}

const expectedTrajectorySchema = z.object({ steps: z.array(z.unknown()) });

function formatExpectedTrajectory(value: DatasetItem['expectedTrajectory']): string {
  const result = expectedTrajectorySchema.safeParse(value);
  return result.success ? `${result.data.steps.length} steps` : 'Yes';
}
