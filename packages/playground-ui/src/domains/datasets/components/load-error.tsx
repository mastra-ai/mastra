import type { ReactNode } from 'react';
import { PermissionDenied } from '@/domains/auth/components/permission-denied';
import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import type { EmptyStateProps } from '@/ds/components/EmptyState';
import { is401UnauthorizedError, is403ForbiddenError } from '@/utils/errors';

export interface LoadErrorProps {
  /** What the host's request failed with. */
  error: unknown;
  /** Named in the permission message, e.g. `datasets`. */
  resource: string;
  /** The heading of any other failure, e.g. `Failed to load datasets`. */
  title: string;
  variant?: EmptyStateProps['variant'];
  /**
   * Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`.
   * Without it, the server's reason shows.
   */
  sessionExpired?: ReactNode;
  /** When set, the server's reason comes with "Try again", e.g. the query's `refetch`. */
  onRetry?: () => void;
}

/** Why a request of the host failed: an expired session, a missing permission, or the server's reason. */
export function LoadError({ error, resource, title, variant, sessionExpired, onRetry }: LoadErrorProps) {
  if (sessionExpired && is401UnauthorizedError(error)) return sessionExpired;
  if (is403ForbiddenError(error)) return <PermissionDenied variant={variant} resource={resource} />;
  return (
    <EmptyState
      tone="error"
      variant={variant}
      titleSlot={title}
      descriptionSlot={error instanceof Error ? error.message : 'An unexpected error occurred. Please try again.'}
      actionSlot={
        onRetry && (
          <Button type="button" size="sm" onClick={onRetry}>
            Try again
          </Button>
        )
      }
    />
  );
}
