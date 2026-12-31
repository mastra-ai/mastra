import type { SavedViewRecord } from '@mastra/react/hooks/observability';
import type { ReactNode } from 'react';
import { SavedViewsSettingsContext } from './saved-views-settings';

export type SavedViewsProviderProps = {
  /**
   * Whether a view can be renamed, deleted or overwritten here, e.g. `view => view.scope !== 'org'` where
   * org-wide views are read-only. Read-only views can still be applied and duplicated. Defaults to all.
   */
  canEdit?: (view: SavedViewRecord) => boolean;
  /**
   * Whether new views can be saved here (save as new view, duplicate), e.g. `false` for a user who may only
   * read views. With `canEdit={() => false}` the views can only be applied. Defaults to true.
   */
  canCreate?: boolean;
  children: ReactNode;
};

/**
 * Turns saved views on for the observability pages below it, with what the reader may do with them. Without
 * it, the pages show none. The host loads the views itself (`useSavedViewRecords` from
 * `@mastra/react/hooks/observability`) and hands them to `useObservabilitySavedViews`.
 */
export function SavedViewsProvider({ canEdit, canCreate, children }: SavedViewsProviderProps) {
  return (
    <SavedViewsSettingsContext.Provider value={{ canEdit, canCreate }}>{children}</SavedViewsSettingsContext.Provider>
  );
}
