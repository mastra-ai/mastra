'use client';

import type { ReactNode } from 'react';
import { useExperimentResultPanel } from './experiment-result-panel-context';
import { DataPanel } from '@/ds/components/DataPanel';

/** The right-aligned header actions (experiment link, trace, navigation), then the close button. */
export function ExperimentResultPanelActions({ children }: { children?: ReactNode }) {
  const { onClose } = useExperimentResultPanel();
  return (
    <DataPanel.HeaderActions>
      {children}
      <DataPanel.CloseButton icon="x" onClick={onClose} />
    </DataPanel.HeaderActions>
  );
}
