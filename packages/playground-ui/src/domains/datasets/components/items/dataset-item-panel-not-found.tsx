'use client';

import type { ReactNode } from 'react';
import { DatasetItemPanelHeader } from './dataset-item-panel-header';
import { DataPanel } from '@/ds/components/DataPanel';

/** The panel when the host has no such item; the host says why (e.g. `Dataset item "x" not found.`). */
export function DatasetItemPanelNotFound({ children }: { children: ReactNode }) {
  return (
    <>
      <DatasetItemPanelHeader />
      <DataPanel.NoData>{children}</DataPanel.NoData>
    </>
  );
}
