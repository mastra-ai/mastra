import type { ReactNode } from 'react';
import { useDatasetItemPanel } from '../../context/dataset-item-panel-context';
import { DatasetItemPanel } from './dataset-item-panel';
import { useIsMobile } from '@/hooks/use-is-mobile';

export interface DatasetItemSidePanelProps {
  /** Places the desktop panel; defaults to an aside beside the page. Mobile always uses the drawer. */
  renderInline?: (panel: ReactNode) => ReactNode;
  /** The open item's body, picked by the host: `DatasetItemPanel.Item`, `.Loading` or `.NotFound`. */
  children: ReactNode;
}

const defaultInline = (panel: ReactNode) => (
  <aside className="border-border1 min-h-0 w-md shrink-0 overflow-y-auto border-l">{panel}</aside>
);

/** Shows the item of the `items/:itemId` route: inline on desktop, as a drawer on mobile. */
export function DatasetItemSidePanel({ renderInline = defaultInline, children }: DatasetItemSidePanelProps) {
  const { currentItemId: itemId, close } = useDatasetItemPanel();
  const isMobile = useIsMobile();

  const panel = (
    <DatasetItemPanel itemId={itemId} onClose={close} variant={isMobile ? 'drawer' : 'inline'}>
      {children}
    </DatasetItemPanel>
  );

  // The drawer stays mounted so it animates in and out; `itemId` drives `open`.
  if (isMobile) return panel;
  if (!itemId) return null;
  return renderInline(panel);
}
