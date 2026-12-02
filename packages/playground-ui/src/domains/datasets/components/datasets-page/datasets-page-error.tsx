import { LoadError } from '../load-error';

/** The datasets page body when the datasets (or the experiments a filter needs) failed to load. */
export function DatasetsPageError({ error }: { error: unknown }) {
  return <LoadError error={error} resource="datasets" title="Failed to load datasets" variant="fill" />;
}
