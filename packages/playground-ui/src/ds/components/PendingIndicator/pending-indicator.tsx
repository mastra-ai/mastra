import { cn } from '@/lib/utils';

export interface PendingIndicatorProps {
  className?: string;
  testId?: string;
  /** Holds the dot back for 300ms, then fades it in, so a reply that starts at once never flashes it. */
  delayed?: boolean;
}

/**
 * A single dot that fades in and out indefinitely, signalling the agent is
 * working before any visible output has streamed.
 */
export const PendingIndicator = ({
  className,
  testId = 'pending-indicator',
  delayed = false,
}: PendingIndicatorProps) => (
  <div
    className={cn(
      'flex items-center text-muted-foreground',
      delayed && 'animate-in delay-300 duration-200 fade-in-0 fill-mode-backwards',
      className,
    )}
    data-testid={testId}
  >
    <span className="size-2 animate-pulse rounded-full bg-muted-foreground" />
  </div>
);
