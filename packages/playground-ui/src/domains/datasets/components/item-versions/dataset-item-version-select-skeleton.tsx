import type { DatasetItemVersionSelectProps } from './dataset-item-version-select';
import { DatasetItemVersionSelectFrame } from './dataset-item-version-select-frame';
import { Select, SelectTrigger, SelectValue } from '@/ds/components/Select';

/** The version picker while the host loads the versions. */
export function DatasetItemVersionSelectSkeleton({ label }: Pick<DatasetItemVersionSelectProps, 'label'>) {
  return (
    <DatasetItemVersionSelectFrame>
      <Select value={null} disabled>
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue placeholder="Loading versions..." className="flex-1" />
        </SelectTrigger>
      </Select>
    </DatasetItemVersionSelectFrame>
  );
}
