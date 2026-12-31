import { Column } from '@/ds/components/Columns';
import { Select, SelectTrigger, SelectValue } from '@/ds/components/Select';

/** The version pickers while the host loads the versions. */
export function DatasetCompareVersionToolbarSkeleton() {
  return (
    <Column.Toolbar>
      <div className="grid w-full grid-cols-[1fr_1fr_1fr_10rem] gap-4">
        <div />
        <Select value={null} disabled>
          <SelectTrigger aria-label="Version A" size="md">
            <SelectValue placeholder="Loading versions..." />
          </SelectTrigger>
        </Select>
        <Select value={null} disabled>
          <SelectTrigger aria-label="Version B" size="md">
            <SelectValue placeholder="Loading versions..." />
          </SelectTrigger>
        </Select>
        <div />
      </div>
    </Column.Toolbar>
  );
}
