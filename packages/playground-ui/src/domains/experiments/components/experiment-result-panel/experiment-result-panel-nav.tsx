'use client';

import { DataPanel } from '@/ds/components/DataPanel';

export interface ExperimentResultPanelNavProps {
  onPrevious?: () => void;
  onNext?: () => void;
}

/** Steps to the previous or next result; a missing callback disables its direction. */
export function ExperimentResultPanelNav({ onPrevious, onNext }: ExperimentResultPanelNavProps) {
  return (
    <DataPanel.NextPrevNav
      onPrevious={onPrevious}
      onNext={onNext}
      previousLabel="Go to previous result"
      nextLabel="Go to next result"
    />
  );
}
