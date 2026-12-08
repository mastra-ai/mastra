import type { SavedViewRecords } from '@mastra/react/hooks/observability';
import { useSavedViewsSettings } from './saved-views-settings';
import type { HostedSavedViewSettings, UseHostedSavedViewsArgs } from './use-hosted-saved-views';
import { useHostedSavedViews } from './use-hosted-saved-views';
import type { SavedViewsController } from '@/ds/components/SavedViews/use-saved-views';

export type UseObservabilitySavedViewsArgs = Omit<UseHostedSavedViewsArgs, 'store' | 'canEdit' | 'canCreate'> & {
  /**
   * The page's stored views and their writes, loaded by the host (`useSavedViewRecords` from
   * `@mastra/react/hooks/observability`). `undefined` when the host stores none.
   */
  store: SavedViewRecords | undefined;
};

/**
 * The saved views of an observability page: the views the host loaded, applied to the page URL and saved back
 * through the host's writes, with what the `SavedViewsProvider` above lets the reader do. `undefined` without a
 * provider or a store, so the host shows no saved views. Pass the result to `ObservabilitySavedViews`.
 */
export function useObservabilitySavedViews({
  store,
  ...args
}: UseObservabilitySavedViewsArgs): SavedViewsController<HostedSavedViewSettings> | undefined {
  const settings = useSavedViewsSettings();
  const views = useHostedSavedViews({ ...args, store, canEdit: settings?.canEdit, canCreate: settings?.canCreate });
  return settings && store ? views : undefined;
}
