import type { ReactNode } from 'react';
import { LoadError } from '../load-error';

export interface DatasetItemsErrorProps {
  error: unknown;
  /** Shown when the session expired, with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** The list's place when the items failed to load. */
export function DatasetItemsError({ error, sessionExpired }: DatasetItemsErrorProps) {
  return (
    <LoadError
      error={error}
      resource="datasets"
      title="Failed to load items"
      variant="fill"
      sessionExpired={sessionExpired}
    />
  );
}
