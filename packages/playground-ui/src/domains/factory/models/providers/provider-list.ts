import { ProviderListError } from './provider-list-error';
import { ProviderListRoot } from './provider-list-root';
import { ProviderListSkeleton } from './provider-list-skeleton';

/**
 * The providers a scope holds keys for, with the ways to add, change and remove them. The host reads the providers
 * and shows `ProviderList.Skeleton` while they load and `ProviderList.Error` when they fail.
 */
export const ProviderList = Object.assign(ProviderListRoot, {
  Skeleton: ProviderListSkeleton,
  Error: ProviderListError,
});
export { IncludedGatewayRow } from './provider-list-root';
export { providerListRowCount } from './provider-connections';
export { ProviderListSkeleton } from './provider-list-skeleton';
export { ProviderListError } from './provider-list-error';
export type { ProviderListCustomEndpoints, ProviderListProps } from './provider-list-root';
