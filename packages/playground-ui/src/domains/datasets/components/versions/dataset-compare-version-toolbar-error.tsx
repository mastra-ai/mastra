import { LoadRetryNotice } from '../load-retry-notice';
import { Column } from '@/ds/components/Columns';

export interface DatasetCompareVersionToolbarErrorProps {
  /** Loads the versions again (e.g. `useAllDatasetVersions().refetch`). */
  onRetry: () => void;
}

/** The version pickers when the host could not load any version: why, and a way to try again. */
export function DatasetCompareVersionToolbarError({ onRetry }: DatasetCompareVersionToolbarErrorProps) {
  return (
    <Column.Toolbar>
      <div className="flex w-full justify-center">
        <LoadRetryNotice message="Could not load the versions." onRetry={onRetry} />
      </div>
    </Column.Toolbar>
  );
}
