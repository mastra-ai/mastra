import type { ReactNode } from 'react';
import { LoadError } from '../load-error';

export interface DatasetsPageErrorProps {
  error: unknown;
  /** Shown when the session expired, with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
  /** Loads them again (e.g. the query's `refetch`); without it, no "Try again" shows. */
  onRetry?: () => void;
}

/** The datasets page body when the datasets (or the experiments a filter needs) failed to load. */
export function DatasetsPageError({ error, sessionExpired, onRetry }: DatasetsPageErrorProps) {
  return (
    <LoadError
      error={error}
      resource="datasets"
      title="Failed to load datasets"
      variant="fill"
      sessionExpired={sessionExpired}
      onRetry={onRetry}
    />
  );
}
