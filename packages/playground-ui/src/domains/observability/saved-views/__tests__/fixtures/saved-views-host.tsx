import type { SavedViewRecord, SavedViewsSource } from '@mastra/react/hooks/observability';
import type { ReactNode } from 'react';
import { SavedViewsProvider } from '../../saved-views-provider';
import { SavedViewsHostContext } from './saved-views-host-context';

/**
 * Plays a host that stores saved views (e.g. Platform): it keeps the store where its pages load the views
 * from, and turns saved views on below it with what the reader may do.
 */
export function SavedViewsHost({
  source,
  queryKeyScope = ['test'],
  canEdit,
  canCreate,
  children,
}: {
  source: SavedViewsSource;
  queryKeyScope?: readonly unknown[];
  canEdit?: (view: SavedViewRecord) => boolean;
  canCreate?: boolean;
  children: ReactNode;
}) {
  return (
    <SavedViewsHostContext.Provider value={{ source, queryKeyScope }}>
      <SavedViewsProvider canEdit={canEdit} canCreate={canCreate}>
        {children}
      </SavedViewsProvider>
    </SavedViewsHostContext.Provider>
  );
}
