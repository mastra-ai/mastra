'use client';

import { DatasetItemPanelHeader } from './dataset-item-panel-header';
import { DataPanel } from '@/ds/components/DataPanel';

/** The panel while the host loads the item. */
export function DatasetItemPanelLoading() {
  return (
    <>
      <DatasetItemPanelHeader />
      <DataPanel.LoadingData />
    </>
  );
}
