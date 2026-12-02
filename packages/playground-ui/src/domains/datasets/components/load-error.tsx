import { PermissionDenied } from '@/domains/auth/components/permission-denied';
import { SessionExpired } from '@/domains/auth/components/session-expired';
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
}

/** Why a request of the host failed: an expired session, a missing permission, or the server's reason. */
export function LoadError({ error, resource, title, variant }: LoadErrorProps) {
  if (is401UnauthorizedError(error)) return <SessionExpired variant={variant} />;
  if (is403ForbiddenError(error)) return <PermissionDenied variant={variant} resource={resource} />;
  return (
    <EmptyState
      tone="error"
      variant={variant}
      titleSlot={title}
      descriptionSlot={error instanceof Error ? error.message : 'An unexpected error occurred. Please try again.'}
    />
  );
}
