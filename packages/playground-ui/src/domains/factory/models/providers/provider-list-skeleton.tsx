import { ProviderRowsSkeleton } from '../provider-rows';
import { ORG_SCOPE_AUDIENCE } from './provider-list-root';

/** While the providers load. `shared` says the keys are shared with the organization, as the list will. */
export function ProviderListSkeleton({ shared = false }: { shared?: boolean }) {
  return <ProviderRowsSkeleton description={shared ? ORG_SCOPE_AUDIENCE : undefined} />;
}
