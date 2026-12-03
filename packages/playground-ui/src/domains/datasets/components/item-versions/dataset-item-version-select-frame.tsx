import type { ReactNode } from 'react';
import { IconHistory } from '@/ds/icons/central/IconHistory';

export function DatasetItemVersionSelectFrame({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-[auto_1fr] items-center gap-4">
      <IconHistory className="size-icon-md opacity-50" />
      {children}
    </div>
  );
}
