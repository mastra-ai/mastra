import type { ReactNode } from 'react';

import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';

/** What a pane says in place of its content. */
export function Centered({ children }: { children: ReactNode }) {
  return <div className="flex min-h-0 flex-1 items-center justify-center p-4 text-center">{children}</div>;
}

export function CenteredSpinner() {
  return (
    <Centered>
      <Spinner size="sm" />
    </Centered>
  );
}

export function CenteredNote({ tone = 'muted', children }: { tone?: 'muted' | 'destructive'; children: ReactNode }) {
  return (
    <Centered>
      <Txt as="span" variant="caption" tone={tone} wrap="anywhere">
        {children}
      </Txt>
    </Centered>
  );
}
