import type { ReactNode } from 'react';
import { statValueClassName } from '@/ds/components/Stat/stat-value-style';
import { cn } from '@/lib/utils';

export function MetricsKpiCardValue({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <strong className={cn(statValueClassName, '[text-box:trim-both_cap_alphabetic]', className)}>{children}</strong>
  );
}
