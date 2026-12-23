import type { ReactNode } from 'react';
import { ExperimentNotFound } from './experiment-not-found';
import { LoadError } from '@/domains/datasets/components/load-error';
import { is404NotFoundError } from '@/utils/errors';

export interface ExperimentNotFoundProps {
  experimentId: string;
  /** Where "Back to experiments" goes. */
  experimentsHref: string;
}

export interface ExperimentPageErrorProps extends ExperimentNotFoundProps {
  /** What loading the experiment failed with. */
  error: unknown;
  /** Shown when the session expired, with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** The experiment page body when the experiment failed to load: not found, an expired session, a missing permission, or the server's reason. */
export function ExperimentPageError({
  error,
  experimentId,
  experimentsHref,
  sessionExpired,
}: ExperimentPageErrorProps) {
  if (is404NotFoundError(error)) {
    return <ExperimentNotFound experimentId={experimentId} experimentsHref={experimentsHref} />;
  }
  return (
    <div className="flex h-full items-center justify-center">
      <LoadError error={error} resource="datasets" title="Failed to load experiment" sessionExpired={sessionExpired} />
    </div>
  );
}
