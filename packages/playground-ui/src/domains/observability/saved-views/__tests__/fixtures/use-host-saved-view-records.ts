import type { SavedViewPage } from '@mastra/core/storage';
import { useSavedViewRecords } from '@mastra/react/hooks/observability';
import type { SavedViewRecords } from '@mastra/react/hooks/observability';
import { useContext } from 'react';
import { SavedViewsHostContext } from './saved-views-host-context';

/** The page's saved views, loaded the way a host does it; `undefined` outside a `SavedViewsHost`. */
export function useHostSavedViewRecords(page: SavedViewPage): SavedViewRecords | undefined {
  const host = useContext(SavedViewsHostContext);
  return useSavedViewRecords({ source: host?.source, page, queryKeyScope: host?.queryKeyScope });
}
