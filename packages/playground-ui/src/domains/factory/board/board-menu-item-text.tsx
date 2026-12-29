import type { ReactNode } from 'react';

import { Txt } from '@/ds/components/Txt';

/** Two lines of a menu row: what it is, and what it does or holds. */
export function BoardMenuItemText({ title, detail }: { title: ReactNode; detail: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span className="truncate">{title}</span>
      <Txt as="span" variant="caption" tone="muted" className="min-w-0">
        <span className="block truncate">{detail}</span>
      </Txt>
    </span>
  );
}
