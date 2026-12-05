import { useState } from 'react';
import type { DatasetCopyProgress } from '../utils/dataset-item-copy';
import { usePendingAction } from '@/hooks/use-pending-action';

/**
 * Runs a copy the host performs and keeps the progress it reports, for the copy dialogs.
 * The progress clears whenever the copy settles.
 */
export function useDatasetCopyAction<Args extends unknown[]>(
  copy: (...args: [...Args, (progress: DatasetCopyProgress) => void]) => Promise<unknown>,
  onError: (error: unknown) => void,
) {
  const [progress, setProgress] = useState<DatasetCopyProgress>();
  const action = usePendingAction(
    async (...args: Args) => {
      try {
        return await copy(...args, setProgress);
      } finally {
        setProgress(undefined);
      }
    },
    { onError },
  );
  return { run: action.run, isRunning: action.isRunning, progress };
}
