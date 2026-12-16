import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import type { EmptyStateArtName } from '@/ds/components/EmptyStateArt';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import { errorFallback, parseError } from '@/lib/errors';

type LoadErrorCause =
  | 'offline'
  | 'signed-out'
  | 'no-access'
  | 'not-found'
  | 'rate-limited'
  | 'rejected'
  | 'unsupported'
  | 'server';

// Each browser words a request that never reached the server differently.
const unreachable = /failed to fetch|networkerror|load failed|fetch failed|network request failed/i;

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  for (const key of ['status', 'statusCode'] as const) {
    const value = (error as Record<string, unknown>)[key];
    if (typeof value === 'number') return value;
  }
  // The client's own wording: "HTTP error! status: 502 - …".
  const match = error instanceof Error ? /\bstatus:\s*(\d{3})\b/.exec(error.message) : null;
  return match ? Number(match[1]) : undefined;
}

/** A request the server never answered: the browser's own error, or one wrapping it with status 0. */
function neverReached(error: unknown): boolean {
  const status = errorStatus(error);
  if (status !== undefined && status !== 0) return false;
  const failure = status === 0 && error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return failure instanceof Error && unreachable.test(failure.message);
}

/** Why a request failed, from the person's side. */
function loadErrorCause(error: unknown): LoadErrorCause {
  if (neverReached(error)) return 'offline';
  const status = errorStatus(error);
  if (status === 401) return 'signed-out';
  if (status === 403) return 'no-access';
  if (status === 404) return 'not-found';
  if (status === 429) return 'rate-limited';
  if (status !== undefined && status >= 400 && status < 500 && status !== 408) return 'rejected';
  if (status === 501) return 'unsupported';
  return 'server';
}

const serverDescription = 'The server returned an error. Try again in a moment.';

/** The reason in a parsed response body, as `MastraClientError` keeps it. */
function bodyReason(error: Error): string | undefined {
  const body = 'body' in error ? error.body : undefined;
  if (typeof body !== 'object' || body === null) return undefined;
  for (const key of ['error', 'detail', 'message'] as const) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

/** The server's own reason, when it gave a readable one: never the client's "HTTP error! status: 502" or an HTML page. */
function serverReason(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  return readable(rawServerReason(error));
}

function rawServerReason(error: Error): unknown {
  // A parsed body speaks for itself, with or without a reason.
  if ('body' in error && typeof error.body === 'object' && error.body !== null) return bodyReason(error);
  const text = error.message.replace(/^HTTP error! status:\s*\d+\s*(?:-\s*)?/, '').trim();
  if (!text) return undefined;
  const reason = parseError(new Error(text)).error;
  return reason === errorFallback ? undefined : reason;
}

function readable(reason: unknown): string | undefined {
  if (typeof reason !== 'string' || !reason.trim()) return undefined;
  if (/HTTP error!|^\s*<|^Request failed \(\d+\)$/i.test(reason)) return undefined;
  return reason;
}

/** What went wrong and what to do next, in plain words: never the raw HTTP status. */
function describeLoadError(error: unknown, resource = 'this'): string {
  switch (loadErrorCause(error)) {
    case 'offline':
      return 'The server could not be reached. Check your connection and try again.';
    case 'signed-out':
      return 'Your session has expired. Please log in again to continue.';
    case 'no-access':
      return `You don’t have permission to access ${resource}. Contact your administrator for access.`;
    case 'not-found':
      return `Couldn’t find ${resource}. It may have been deleted.`;
    case 'rate-limited':
      return 'Too many requests. Wait a moment and try again.';
    case 'unsupported':
      return serverReason(error) ?? 'This server doesn’t support this yet. Upgrade it to use this page.';
    case 'rejected':
    case 'server':
      return serverReason(error) ?? serverDescription;
  }
}

const causeArt: Record<LoadErrorCause, EmptyStateArtName> = {
  offline: 'disconnected',
  'signed-out': 'locked',
  'no-access': 'locked',
  'not-found': 'not-a-member',
  'rate-limited': 'rate-limited',
  rejected: 'server-error',
  unsupported: 'server-error',
  server: 'server-error',
};

// Repeating the request can fix a dropped connection, a busy or failing server, not a refusal.
const retryable = new Set<LoadErrorCause>(['offline', 'rate-limited', 'server']);

// Access and session answers aren't failures: red only when something broke.
const failures = new Set<LoadErrorCause>(['offline', 'rate-limited', 'rejected', 'server']);

export type LoadErrorStateProps = {
  /** What couldn't load, e.g. `Couldn’t load workflows`. */
  title: ReactNode;
  /** What the request failed with. */
  error: unknown;
  /** Repeats the request, e.g. the query's `refetch`. Shown only when retrying can help. */
  onRetry?: () => void;
  /** The retry is in flight. */
  retrying?: boolean;
  /** Named in the access and not-found messages, e.g. `workflows` or `this factory`. */
  resource?: string;
  /** The product's drawing, shown failing when the server broke. Other causes show their own. */
  art?: EmptyStateArtName;
  /** `fill` (default) is a full-page or full-tab state with a drawing; `inline` a small one in a panel. */
  variant?: 'fill' | 'inline';
  /** Shown instead when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
};

/** A page or tab whose data failed to load: why, in plain words, and a way out when there is one. */
export function LoadErrorState({
  title,
  error,
  onRetry,
  retrying = false,
  resource,
  art,
  variant = 'fill',
  sessionExpired,
}: LoadErrorStateProps) {
  const cause = loadErrorCause(error);
  if (cause === 'signed-out' && sessionExpired) return sessionExpired;

  const failed = failures.has(cause);
  const fill = variant === 'fill';
  const productArt = failed && cause !== 'offline' && cause !== 'rate-limited' ? art : undefined;

  const action = retryable.has(cause) && onRetry && (
    <Button icon={<IconArrowRotateCounterClockwise />} onClick={() => onRetry()} loading={retrying}>
      Retry
    </Button>
  );

  return (
    <EmptyState
      variant={variant}
      layout={fill ? 'split' : 'stacked'}
      tone={failed ? 'error' : 'default'}
      iconSlot={
        fill ? <EmptyStateArt name={productArt ?? causeArt[cause]} state={productArt ? 'failed' : 'idle'} /> : undefined
      }
      titleSlot={<span role="alert">{title}</span>}
      descriptionSlot={describeLoadError(error, resource)}
      actionSlot={action || undefined}
    />
  );
}
