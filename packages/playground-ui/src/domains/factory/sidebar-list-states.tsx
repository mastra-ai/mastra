import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { Sidebar } from '@/ds/components/Sidebar';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';

/** @deprecated Use `Sidebar.NavSkeleton`. */
export const SidebarNavigationSkeleton = Sidebar.NavSkeleton;

/**
 * A sidebar list that failed to load. Retry, offered when there is an `onRetry`, is an icon, like the section
 * header's actions above it, so the message keeps the narrow sidebar's width.
 */
export function SidebarLoadError({
  children,
  onRetry,
  retrying,
  announce = true,
}: {
  children: ReactNode;
  onRetry?: () => void;
  /** The retry is in flight; the action waits for it instead of stacking requests. */
  retrying?: boolean;
  /** Read the failure out as an alert. Off for a list that has always failed quietly. */
  announce?: boolean;
}) {
  return (
    <div role={announce ? 'alert' : undefined} className="flex min-w-0 items-center justify-between gap-2 py-0.5 pl-3">
      <Txt as="p" variant="label" className="m-0 min-w-0 truncate text-destructive-foreground">
        {children}
      </Txt>
      {onRetry && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Retry"
          tooltip="Retry"
          className="shrink-0"
          disabled={retrying}
          onClick={onRetry}
        >
          <IconArrowRotateCounterClockwise aria-hidden />
        </Button>
      )}
    </div>
  );
}

/** A sidebar list that loaded with nothing in it. */
export function SidebarEmptyNote({ children }: { children: ReactNode }) {
  return (
    <Txt as="p" variant="label" tone="muted" role="status" className="m-0 px-3 py-1.5">
      {children}
    </Txt>
  );
}
