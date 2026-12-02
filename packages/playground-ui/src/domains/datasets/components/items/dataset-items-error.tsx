import { LoadError } from '../load-error';

/** The list's place when the items failed to load. */
export function DatasetItemsError({ error }: { error: unknown }) {
  return <LoadError error={error} resource="datasets" title="Failed to load items" variant="fill" />;
}
