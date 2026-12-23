'use client';

import type { ReactNode } from 'react';
import { MetricList } from '../comparison/metric-list';

/** The result's figures, as rows: `Usage` (or `UsageSkeleton`), `Details`, `Tags`, `Scores`. */
export function ExperimentResultPanelMetrics({ children }: { children: ReactNode }) {
  return <MetricList>{children}</MetricList>;
}
