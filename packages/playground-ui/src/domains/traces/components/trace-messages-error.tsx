import type { ReactNode } from 'react';
import { LoadErrorState } from '@/ds/components/LoadErrorState';

export interface TraceMessagesErrorProps {
  /** The error the host's request for the trace's spans failed with. */
  error: unknown;
  /** Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** Stands in for `TraceThreadItemView` when the trace's spans failed to load. */
export function TraceMessagesError({ error, sessionExpired }: TraceMessagesErrorProps) {
  return (
    <div className="flex h-full items-center justify-center p-4">
      <LoadErrorState
        variant="inline"
        title="Failed to load partial thread"
        error={error}
        resource="this trace"
        sessionExpired={sessionExpired}
      />
    </div>
  );
}
