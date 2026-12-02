import { LoadError } from '@/domains/datasets/components/load-error';

export interface ExperimentsPageErrorProps {
  /** What the host's request failed with. */
  error: unknown;
  /** The records the failed request read, named when the user may not read them. Defaults to `experiments`. */
  resource?: 'experiments' | 'datasets';
}

/** The experiments page body when the experiments, or the datasets that name them, failed to load. */
export function ExperimentsPageError({ error, resource = 'experiments' }: ExperimentsPageErrorProps) {
  return <LoadError error={error} resource={resource} title="Failed to load experiments" variant="fill" />;
}
