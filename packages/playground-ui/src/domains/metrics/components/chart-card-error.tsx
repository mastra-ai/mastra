import { is401UnauthorizedError, is403ForbiddenError } from '@mastra/react/hooks/query';
import type { ReactNode } from 'react';
import { PermissionDenied } from '@/domains/auth/components/permission-denied';
import { Button } from '@/ds/components/Button';
import { MetricsCard } from '@/ds/components/MetricsCard';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Why the server refused the query as asked: the first message of a 422's `issues`, such as a range
 * over what it reads at once. Retrying gets the same answer, so the card says this instead.
 */
function refusalReason(error: unknown): string | undefined {
  if (!isRecord(error) || error.status !== 422 || !isRecord(error.body)) return undefined;
  const { issues } = error.body;
  if (!Array.isArray(issues)) return undefined;
  const message = issues.find(issue => isRecord(issue) && typeof issue.message === 'string')?.message;
  return typeof message === 'string' && message.trim() ? message : undefined;
}

export type ChartCardErrorProps = {
  /** Explains an expired session, a missing permission or a query the server refuses. */
  error?: unknown;
  /** Lets the user try a failed request again. */
  onRetry?: () => void;
  /**
   * Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`.
   * Without it, the card reads as any other failure.
   */
  sessionExpired?: ReactNode;
};

/** Fills a chart card's body when its data failed to load. */
export function ChartCardError({ error, onRetry, sessionExpired }: ChartCardErrorProps) {
  if (sessionExpired && is401UnauthorizedError(error)) return sessionExpired;
  if (is403ForbiddenError(error)) return <PermissionDenied resource="traces" />;
  const refused = refusalReason(error);
  if (refused) {
    return (
      <div className="flex h-full items-center justify-center">
        <MetricsCard.Error message={refused} />
      </div>
    );
  }
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3">
      <MetricsCard.Error message="Couldn't load this data. Try again in a moment." />
      {onRetry && (
        <Button size="sm" icon={<IconArrowRotateCounterClockwise />} onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}
