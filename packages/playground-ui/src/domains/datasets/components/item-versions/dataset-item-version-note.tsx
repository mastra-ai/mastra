import type { ReactNode } from 'react';
import { Txt } from '@/ds/components/Txt';

/** A column with nothing to show: the version is missing, or failed to load. */
export function DatasetItemVersionNote({ children }: { children: ReactNode }) {
  return (
    <Txt as="p" variant="body" tone="muted">
      {children}
    </Txt>
  );
}
