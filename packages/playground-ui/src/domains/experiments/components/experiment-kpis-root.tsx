import type { ReactNode } from 'react';
import { MetricsCardGroup } from '@/ds/components/MetricsCardGroup';

/** Headline numbers for a run, shown above its results like the Metrics page KPIs: one card per figure. */
export function ExperimentKpisRoot({ children }: { children: ReactNode }) {
  return <MetricsCardGroup>{children}</MetricsCardGroup>;
}
