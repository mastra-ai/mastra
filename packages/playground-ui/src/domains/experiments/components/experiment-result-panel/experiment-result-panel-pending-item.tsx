'use client';

import type { ReactNode } from 'react';
import { DataPanel } from '@/ds/components/DataPanel';

export function ExperimentResultPanelPendingItem({
  itemId,
  onClose,
  fallback,
}: {
  itemId: string;
  onClose: () => void;
  fallback: ReactNode;
}) {
  return (
    <>
      <DataPanel.Header>
        <DataPanel.Heading>
          Experiment item
          <DataPanel.CopyId id={itemId} label="item ID" />
        </DataPanel.Heading>
        <DataPanel.HeaderActions>
          <DataPanel.CloseButton icon="x" onClick={onClose} />
        </DataPanel.HeaderActions>
      </DataPanel.Header>
      {fallback}
    </>
  );
}
