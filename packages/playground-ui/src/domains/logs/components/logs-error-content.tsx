import {
  is401UnauthorizedError,
  is403ForbiddenError,
  isObservabilityUnavailableError,
  isUnsupportedObservabilityOperationError,
} from '@mastra/react/hooks/query';
import type { ReactNode } from 'react';
import { PermissionDenied } from '@/domains/auth/components/permission-denied';
import { EmptyState } from '@/ds/components/EmptyState';

export interface LogsErrorContentProps {
  /** The error from a useLogs query. */
  error: unknown;
  /** Passed to PermissionDenied (usually 'logs'). */
  resource: string;
  /** Title shown on the generic error fallback. */
  errorTitle: string;
  /**
   * Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`.
   * Without it, the error reads as any other failure.
   */
  sessionExpired?: ReactNode;
}

/**
 * Renders the appropriate fallback content for a logs-related query error:
 * the host's `sessionExpired` for 401, `<PermissionDenied />` for 403, otherwise `<EmptyState tone="error" />`.
 * Mirror of `TracesErrorContent` for the logs domain.
 */
export function LogsErrorContent({ error, resource, errorTitle, sessionExpired }: LogsErrorContentProps) {
  if (sessionExpired && is401UnauthorizedError(error)) return sessionExpired;
  if (is403ForbiddenError(error)) return <PermissionDenied resource={resource} />;
  if (isObservabilityUnavailableError(error)) {
    return (
      <EmptyState
        titleSlot="Observability storage is not available"
        descriptionSlot="The observability storage domain is disabled or not configured. Enable it in your storage configuration to view logs in Studio."
      />
    );
  }
  if (isUnsupportedObservabilityOperationError(error, 'logs')) {
    return (
      <EmptyState
        titleSlot="Logs are not available with your current storage"
        descriptionSlot="The configured observability storage provider does not support listing logs. Switch to a storage provider with logs support to view runtime logs in Studio."
      />
    );
  }
  const message = error instanceof Error ? error.message : undefined;
  return <EmptyState tone="error" titleSlot={errorTitle} descriptionSlot={message ?? 'Unknown error'} />;
}
