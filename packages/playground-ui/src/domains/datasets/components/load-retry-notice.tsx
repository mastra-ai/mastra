import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

export interface LoadRetryNoticeProps {
  /** What could not be loaded, e.g. `Could not load the datasets.` */
  message: string;
  /** Asks for it again (e.g. the query's `refetch`). */
  onRetry: () => void;
  /** Other ways forward, next to "Try again". */
  children?: ReactNode;
}

/**
 * Says a load of the host failed and offers to try again, in place of the control it would fill. Its buttons
 * never submit the form around it.
 */
export function LoadRetryNotice({ message, onRetry, children }: LoadRetryNoticeProps) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2">
      <Txt as="span" variant="body-sm" tone="muted">
        {message}
      </Txt>
      <Button type="button" size="sm" variant="ghost" onClick={onRetry}>
        Try again
      </Button>
      {children}
    </div>
  );
}
