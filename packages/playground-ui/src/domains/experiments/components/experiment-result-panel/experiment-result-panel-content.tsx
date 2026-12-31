'use client';

import type { ReactNode } from 'react';
import { sectionStackClass } from '../comparison/comparison-section';
import { DataPanel } from '@/ds/components/DataPanel';

/** The scrollable body: `Metrics`, then `Payloads`, stacked. */
export function ExperimentResultPanelContent({ children }: { children: ReactNode }) {
  return (
    <DataPanel.Content>
      <div className={sectionStackClass}>{children}</div>
    </DataPanel.Content>
  );
}
