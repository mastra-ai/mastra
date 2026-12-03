'use client';

import type { ReactNode } from 'react';
import { DataPanel } from '@/ds/components/DataPanel';

/** The panel's header: the review actions on the left, then `ExperimentResultPanel.Actions` on the right. */
export function ExperimentResultPanelHeader({ children }: { children: ReactNode }) {
  return <DataPanel.Header>{children}</DataPanel.Header>;
}
