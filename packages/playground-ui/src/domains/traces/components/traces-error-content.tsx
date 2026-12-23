import { is401UnauthorizedError, is403ForbiddenError } from '@mastra/react/hooks/query';
import type { ReactNode } from 'react';
import { PermissionDenied } from '@/domains/auth/components/permission-denied';
import { EmptyState } from '@/ds/components/EmptyState';
import { parseError } from '@/lib/errors';

export interface TracesErrorContentProps {
  /** The error from a useTraces / useTraceLightSpans / etc. query. */
  error: unknown;
  /** Passed to PermissionDenied (e.g. 'traces' / 'trace'). */
  resource: string;
  /** Title shown on the generic error fallback. */
  errorTitle: string;
  /** An action under the generic error, such as a retry button. */
  actionSlot?: ReactNode;
  /**
   * Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`.
   * Without it, the error reads as any other failure.
   */
  sessionExpired?: ReactNode;
}

/**
 * Renders the appropriate fallback content for a traces-related query error:
 * the host's `sessionExpired` for 401, `<PermissionDenied />` for 403, otherwise `<EmptyState tone="error" />`.
 *
 * The consumer wraps it in whatever layout they want (PageLayout for the list page,
 * a centered div for the detail page, etc.) — this component only owns the 3-branch decision.
 */
export function TracesErrorContent({
  error,
  resource,
  errorTitle,
  actionSlot,
  sessionExpired,
}: TracesErrorContentProps) {
  if (sessionExpired && is401UnauthorizedError(error)) return sessionExpired;
  if (is403ForbiddenError(error)) return <PermissionDenied resource={resource} />;
  const parsed = error instanceof Error ? parseError(error) : undefined;
  return (
    <EmptyState
      tone="error"
      titleSlot={errorTitle}
      descriptionSlot={parsed?.error ?? 'Unknown error'}
      actionSlot={actionSlot}
    />
  );
}
