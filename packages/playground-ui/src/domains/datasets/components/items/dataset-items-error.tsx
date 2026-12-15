import type { ReactNode } from 'react';
import { LoadErrorState } from '@/ds/components/LoadErrorState';

export interface DatasetItemsErrorProps {
  error: unknown;
  /** Shown when the session expired, with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** The list's place when the items failed to load. */
export function DatasetItemsError({ error, sessionExpired }: DatasetItemsErrorProps) {
  return (
    <LoadErrorState
      title="Failed to load items"
      error={error}
      resource="datasets"
      art="datasets"
      sessionExpired={sessionExpired}
    />
  );
}
