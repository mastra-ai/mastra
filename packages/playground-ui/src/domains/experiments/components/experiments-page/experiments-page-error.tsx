import type { ReactNode } from 'react';
import { LoadError } from '@/domains/datasets/components/load-error';

export interface ExperimentsPageErrorProps {
  /** What the host's request failed with. */
  error: unknown;
  /** The records the failed request read, named when the user may not read them. Defaults to `experiments`. */
  resource?: 'experiments' | 'datasets';
  /** Shown when the session expired, with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** The experiments page body when the experiments, or the datasets that name them, failed to load. */
export function ExperimentsPageError({ error, resource = 'experiments', sessionExpired }: ExperimentsPageErrorProps) {
  return (
    <LoadError
      error={error}
      resource={resource}
      title="Failed to load experiments"
      variant="fill"
      sessionExpired={sessionExpired}
    />
  );
}
