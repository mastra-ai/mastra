import type { ReactNode } from 'react';
import { Txt } from '@/ds/components/Txt';
import { IconBrain } from '@/ds/icons/central/IconBrain';

/** The observational memory part of the Memory card: a heading over the progress and actions it holds. */
export function ObservationalMemorySection({ children }: { children: ReactNode }) {
  return (
    <div className="w-full min-w-0 overflow-hidden p-4">
      <div className="mb-3 flex items-center gap-2">
        <IconBrain tone="purple" className="size-icon-md" />
        <Txt as="h3" variant="subheading" tone="ink">
          Observational Memory
        </Txt>
      </div>
      {children}
    </div>
  );
}
