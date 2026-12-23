import type { ReactNode } from 'react';
import { TracesErrorContent } from './traces-error-content';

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
      <TracesErrorContent
        error={error}
        resource="trace"
        errorTitle="Failed to load partial thread"
        sessionExpired={sessionExpired}
      />
    </div>
  );
}
