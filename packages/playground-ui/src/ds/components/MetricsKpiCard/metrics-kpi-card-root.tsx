import type { ReactNode } from 'react';
import { Card, CardContent } from '@/ds/components/Card';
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
      <CardContent className="grid gap-1.5">{children}</CardContent>
    </Card>
  );
}
