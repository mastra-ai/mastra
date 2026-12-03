import { ObservabilitySavedViews } from '@/domains/observability/saved-views';
import type { ObservabilitySavedViewsProps } from '@/domains/observability/saved-views';

export type TracesExplorerSavedViewsProps = Omit<ObservabilitySavedViewsProps, 'page'>;

/**
 * Saved views of the traces page. The host loads them (`useObservabilitySavedViews` with `page: 'traces'`,
 * its search params and its column picker) and shows this part once it has them.
 */
export function TracesExplorerSavedViews(props: TracesExplorerSavedViewsProps) {
  return <ObservabilitySavedViews page="traces" {...props} />;
}
