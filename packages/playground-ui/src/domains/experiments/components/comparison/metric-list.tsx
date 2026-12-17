'use client';

import type { ReactNode } from 'react';
import { metricListClass } from './comparison-metric-list';
import { cn } from '@/utils/cn';

/** A key/value list of figures without trends, built from `MetricRow` children. */
export function MetricList({ children }: { children: ReactNode }) {
  return <dl className={cn(metricListClass, 'grid-cols-[minmax(0,1fr)_auto]')}>{children}</dl>;
}
