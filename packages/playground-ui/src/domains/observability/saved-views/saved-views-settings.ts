import type { SavedViewRecord } from '@mastra/react/hooks/observability';
import { createContext, useContext } from 'react';

/** What a reader may do with the saved views of the observability pages below a `SavedViewsProvider`. */
export type SavedViewsSettings = {
  canEdit?: (view: SavedViewRecord) => boolean;
  canCreate?: boolean;
};

export const SavedViewsSettingsContext = createContext<SavedViewsSettings | undefined>(undefined);

/** `undefined` without a `SavedViewsProvider` above: the pages show no saved views. */
export const useSavedViewsSettings = () => useContext(SavedViewsSettingsContext);
