import type { ReactNode } from 'react';

import { TraceMessagesSkeleton } from '../trace-messages-skeleton';
import { TraceSpanTreeSkeleton } from '../trace-span-tree-skeleton';
import { TracesErrorContent } from '../traces-error-content';
import { Card } from '@/ds/components/Card';
import { Notice } from '@/ds/components/Notice';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { controlSizeClasses } from '@/ds/primitives/control-size';
import { cn } from '@/lib/utils';

const ROWS = [0, 1, 2];

export interface ThreadTraceSkeletonProps {
  /** Mirrors the resolved rows: adds the Feedback tab between Messages and Scores. */
  withFeedback?: boolean;
}

/**
 * Same geometry as the resolved `ThreadTrace` rows — the `ThreadTraceDivider` grid with the trace link and tabs
 * centered over the messages column, then the `px-4` messages column next to a details card that is clamped to it
 * (`h-0 min-h-full`) and holds the span tree — so the panel does not reflow once the thread's traces arrive.
 *
 * The whole skeleton waits 500ms before fading in, so fast responses swap straight to content without a flash.
 */
export function ThreadTraceSkeleton({ withFeedback = false }: ThreadTraceSkeletonProps) {
  const tabWidths = withFeedback ? ['w-24', 'w-22', 'w-18'] : ['w-24', 'w-18'];

  return (
    <div
      role="status"
      aria-label="Loading thread"
      className="min-h-0 animate-in overflow-hidden delay-500 duration-200 fade-in-0 fill-mode-backwards"
    >
      {ROWS.map(idx => (
        <div key={idx} className="flex flex-col pb-4">
          <div data-slot="thread-trace-divider-skeleton" className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="flex min-w-0 items-center gap-3 py-3 pl-4">
              <span className="h-px flex-1 bg-border" />
              <div className="flex shrink-0 items-center gap-2">
                <Skeleton className={cn('w-26 rounded-md', controlSizeClasses.sm)} />
                <span className="h-4 w-px bg-border" />
                <div className="flex items-center gap-0.5">
                  {tabWidths.map(width => (
                    <Skeleton
                      key={width}
                      data-slot="thread-tab-skeleton"
                      className={cn('rounded-full', controlSizeClasses.sm, width)}
                    />
                  ))}
                </div>
              </div>
              <span className="h-px flex-1 bg-border" />
            </div>
            <div className="flex items-center pr-4">
              <span className="h-px flex-1 bg-border" />
            </div>
          </div>
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div data-slot="thread-messages-skeleton" className="min-w-0 px-4">
              <TraceMessagesSkeleton delayed={false} />
            </div>
            <Card elevation="raised" className="mx-4 h-0 min-h-full min-w-0 overflow-hidden">
              <div className="px-4 pt-2 pb-4">
                <TraceSpanTreeSkeleton />
              </div>
            </Card>
          </div>
        </div>
      ))}
    </div>
  );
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
      <TracesErrorContent error={error} resource="traces" errorTitle={title} sessionExpired={sessionExpired} />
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
