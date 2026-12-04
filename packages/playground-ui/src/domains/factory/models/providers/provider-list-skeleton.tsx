import { ProviderRowsSkeleton } from '../provider-rows';
import { ORG_SCOPE_AUDIENCE } from './provider-list-root';

/**
 * While the providers load. `shared` says the keys are shared with the organization, as the list will; `rows` is how
 * many rows the list is expected to hold, e.g. `providerListRowCount` of the last list seen.
 */
export function ProviderListSkeleton({ shared = false, rows }: { shared?: boolean; rows?: number }) {
  return <ProviderRowsSkeleton description={shared ? ORG_SCOPE_AUDIENCE : undefined} rows={rows} />;
}
