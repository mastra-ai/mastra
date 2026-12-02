import { useSavedViewsSource } from './saved-views-source';
import type { HostedSavedViewSettings, UseHostedSavedViewsArgs } from './use-hosted-saved-views';
import { useHostedSavedViews } from './use-hosted-saved-views';
import type { SavedViewsController } from '@/ds/components/SavedViews/use-saved-views';

export type UseObservabilitySavedViewsArgs = Omit<
  UseHostedSavedViewsArgs,
  'source' | 'queryKeyScope' | 'canEdit' | 'canCreate'
>;

/**
 * The saved views of an observability page, from the store a `SavedViewsProvider` above supplies:
 * listed through it, applied to the page URL, saved back through it. `undefined` without a provider,
 * so the host shows no saved views. Pass the result to `ObservabilitySavedViews`.
 */
export function useObservabilitySavedViews(
  args: UseObservabilitySavedViewsArgs,
): SavedViewsController<HostedSavedViewSettings> | undefined {
  const context = useSavedViewsSource();
  const views = useHostedSavedViews({
    ...args,
    source: context?.source,
    queryKeyScope: context?.queryKeyScope ?? [],
    canEdit: context?.canEdit,
    canCreate: context?.canCreate,
  });
  return context ? views : undefined;
}
