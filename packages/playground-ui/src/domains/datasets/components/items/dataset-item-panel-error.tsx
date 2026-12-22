'use client';

import { LoadRetryNotice } from '../load-retry-notice';
import { DatasetItemPanelHeader } from './dataset-item-panel-header';
import { DataPanel } from '@/ds/components/DataPanel';

/** The panel when the host could not load the item (a failed request, not a missing item): why, and a retry. */
export function DatasetItemPanelError({ onRetry }: { onRetry: () => void }) {
  return (
    <>
      <DatasetItemPanelHeader />
      <DataPanel.NoData>
        <LoadRetryNotice message="Could not load the item." onRetry={onRetry} />
      </DataPanel.NoData>
    </>
  );
}
