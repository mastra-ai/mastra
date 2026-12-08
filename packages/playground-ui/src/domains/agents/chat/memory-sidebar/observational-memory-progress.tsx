import type { ReactNode } from 'react';
import { TooltipProvider } from '@/ds/components/Tooltip';

/** Lays the observational memory progress bars out side by side. */
export function ObservationalMemoryProgress({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider delayDuration={0}>
      <div className="mb-3 flex gap-3">{children}</div>
    </TooltipProvider>
  );
}
