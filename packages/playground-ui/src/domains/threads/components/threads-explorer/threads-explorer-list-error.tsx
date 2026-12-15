import type { ReactNode } from 'react';
import { LoadErrorState } from '@/ds/components/LoadErrorState';

export type ThreadsExplorerListErrorProps = {
  /** The failed thread query's error. */
  error: unknown;
  /** Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
};

/** The list failed to load: pass it as `ThreadsExplorer.Body`'s `fallback`. */
export function ThreadsExplorerListError({ error, sessionExpired }: ThreadsExplorerListErrorProps) {
  return (
    <LoadErrorState
      title="Failed to load threads"
      error={error}
      resource="threads"
      art="traces"
      sessionExpired={sessionExpired}
    />
  );
}
