import type { ReactNode } from 'react';
import { LoadErrorState } from '@/ds/components/LoadErrorState';

export interface DatasetsPageErrorProps {
  error: unknown;
  /** Shown when the session expired, with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
  /** Loads them again (e.g. the query's `refetch`); without it, no Retry shows. */
  onRetry?: () => void;
  /** The retry is in flight. */
  retrying?: boolean;
}

/** The datasets page body when the datasets (or the experiments a filter needs) failed to load. */
export function DatasetsPageError({ error, sessionExpired, onRetry, retrying }: DatasetsPageErrorProps) {
  return (
    <LoadErrorState
      title="Failed to load datasets"
      error={error}
      resource="datasets"
      art="datasets"
      onRetry={onRetry}
      retrying={retrying}
      sessionExpired={sessionExpired}
    />
  );
}
