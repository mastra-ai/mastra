'use client';

import { DatasetItemPanelContext } from './dataset-item-panel-context';
import type { DatasetItemPanelProps } from './dataset-item-panel-context';
import { DataPanel } from '@/ds/components/DataPanel';

/** A dataset item's details, as a drawer or an inline card. The host picks the body for each state. */
export function DatasetItemPanelRoot({ itemId, onClose, variant = 'drawer', children }: DatasetItemPanelProps) {
  const title = `Dataset item ${itemId ?? ''}`;
  const body = itemId ? (
    <DatasetItemPanelContext.Provider value={{ onClose }}>{children}</DatasetItemPanelContext.Provider>
  ) : null;

  if (variant === 'inline') {
    if (!body) return null;
    return (
      <DataPanel variant="inline" title={title}>
        {body}
      </DataPanel>
    );
  }

  return (
    <DataPanel open={Boolean(itemId)} onClose={onClose} title={title}>
      {body}
    </DataPanel>
  );
}
