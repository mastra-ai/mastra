import { ObservabilitySavedViews } from '@/domains/observability/saved-views';
import type { ObservabilitySavedViewsProps } from '@/domains/observability/saved-views';

export type LogsSavedViewsProps = Omit<ObservabilitySavedViewsProps, 'page'>;

/**
 * Saved views of the logs page, placed by the host next to `LogsToolbar`. The host loads them
 * (`useObservabilitySavedViews` with `page: 'logs'`) and shows this part once it has them.
 */
export function LogsSavedViews(props: LogsSavedViewsProps) {
  return <ObservabilitySavedViews page="logs" {...props} />;
}
