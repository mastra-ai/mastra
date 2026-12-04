import type { ReactNode } from 'react';
import { Card, CardContent } from '@/ds/components/Card';
import { titleGap } from '@/ds/primitives/stack';
import { cn } from '@/lib/utils';

export type MetricsKpiCardRootProps = {
  children: ReactNode;
  className?: string;
  /** The reading is loading or being replaced. */
  busy?: boolean;
};

export function MetricsKpiCardRoot({ children, className, busy }: MetricsKpiCardRootProps) {
  return (
    <Card className={cn('min-w-72 flex-1', className)} aria-busy={busy || undefined}>
      {/* The label sits over its reading like any title over its value; the footer adds its own hairline. */}
      <CardContent className={titleGap}>{children}</CardContent>
    </Card>
  );
}
