'use client';

import type { ReactNode } from 'react';
import { usePanelClose } from './dataset-item-panel-context';
import { DataPanel } from '@/ds/components/DataPanel';

export function DatasetItemPanelHeader({ actions }: { actions?: ReactNode }) {
  const onClose = usePanelClose();
  return (
    <DataPanel.Header>
      <DataPanel.Heading>Dataset item</DataPanel.Heading>
      <DataPanel.HeaderActions>
        {actions}
        <DataPanel.CloseButton icon="x" onClick={onClose} tooltip="Close detail panel" />
      </DataPanel.HeaderActions>
    </DataPanel.Header>
  );
}
