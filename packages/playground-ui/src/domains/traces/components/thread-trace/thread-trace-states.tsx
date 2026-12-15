import type { ReactNode } from 'react';

import { ThreadViewSkeleton } from '../thread-view-skeleton';
import type { ThreadViewSkeletonProps } from '../thread-view-skeleton';
import { LoadErrorState } from '@/ds/components/LoadErrorState';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';

/** The thread while its turns load: same geometry as the rows, so nothing reflows once they arrive. */
export function ThreadTraceSkeleton(props: ThreadViewSkeletonProps) {
  return <ThreadViewSkeleton {...props} />;
}

/** A thread with no traces. */
export function ThreadTraceEmpty({ children = 'No traces found for this thread.' }: { children?: ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center p-4">
      <Txt variant="body" tone="muted">
        {children}
      </Txt>
    </div>
  );
}

export interface ThreadTraceErrorProps {
  /** The error the host's thread request failed with. */
  error: unknown;
  title?: string;
  /** Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** A thread that failed to load: session expired, access denied, or the error itself. */
export function ThreadTraceError({ error, title = 'Failed to load traces', sessionExpired }: ThreadTraceErrorProps) {
  return (
    <div className="flex h-full items-center justify-center p-4">
      <LoadErrorState variant="inline" title={title} error={error} resource="traces" sessionExpired={sessionExpired} />
    </div>
  );
}

export interface ThreadTraceOlderTurnsErrorProps {
  /** Asks for the older turns again (e.g. the list query's `fetchNextPage`). */
  onRetry: () => void;
}

/**
 * Above the turns when the host could not load older ones: the turns already shown stay, and "Try again"
 * asks once more. Put it first among `ThreadTrace`'s children.
 */
export function ThreadTraceOlderTurnsError({ onRetry }: ThreadTraceOlderTurnsErrorProps) {
  return (
    <div className="px-4 py-2">
      <Notice variant="destructive" role="alert">
        <Notice.Message>Could not load older turns.</Notice.Message>
        <Notice.Button onClick={onRetry}>Try again</Notice.Button>
      </Notice>
    </div>
  );
}
