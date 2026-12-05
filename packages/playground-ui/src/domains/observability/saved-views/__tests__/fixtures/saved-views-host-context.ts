import type { SavedViewsSource } from '@mastra/react/hooks/observability';
import { createContext } from 'react';

export type SavedViewsHostSource = { source: SavedViewsSource; queryKeyScope: readonly unknown[] };

/** Where a test host keeps its saved-views store; `undefined` outside a `SavedViewsHost`. */
export const SavedViewsHostContext = createContext<SavedViewsHostSource | undefined>(undefined);
