import { ObservabilitySavedViews } from '@/domains/observability/saved-views';
import type { ObservabilitySavedViewsProps } from '@/domains/observability/saved-views';

export type ThreadsExplorerSavedViewsProps = Omit<ObservabilitySavedViewsProps, 'page'>;

/**
 * Saved views of the threads page. The host loads them (`useObservabilitySavedViews` with `page: 'threads'`,
 * its search params and its column picker) and shows this part once it has them.
 */
export function ThreadsExplorerSavedViews(props: ThreadsExplorerSavedViewsProps) {
  return <ObservabilitySavedViews page="threads" {...props} />;
}
