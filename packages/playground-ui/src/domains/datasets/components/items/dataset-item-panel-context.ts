import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

export const DatasetItemPanelContext = createContext<{ onClose: () => void } | undefined>(undefined);

export function usePanelClose() {
  const context = useContext(DatasetItemPanelContext);
  if (!context) throw new Error('DatasetItemPanel parts must be rendered inside <DatasetItemPanel>.');
  return context.onClose;
}

export interface DatasetItemPanelProps {
  /** The item the panel is open for. Keep the drawer mounted and pass `undefined` to close it, so it animates out. */
  itemId?: string;
  onClose: () => void;
  /**
   * `drawer` (default) portals the panel over the app. `inline` renders it in the document flow
   * (e.g. inside the route side panel) and renders nothing while no item is open.
   */
  variant?: 'drawer' | 'inline';
  /** `DatasetItemPanel.Item` once the host has the item; `DatasetItemPanel.Loading` or `NotFound` until then. */
  children?: ReactNode;
}
