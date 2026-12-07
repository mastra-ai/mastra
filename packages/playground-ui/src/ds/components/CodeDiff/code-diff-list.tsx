'use client';

import { Virtualizer } from '@pierre/diffs/react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface CodeDiffListProps {
  children: ReactNode;
  className?: string;
  /** Draws the list's own rounded border, for a list that stands alone rather than filling a panel edge to edge. */
  framed?: boolean;
}

/** Stacks `CodeDiff`s edge to edge like a pull request, rendering only the lines in view so long change sets stay fast. */
export function CodeDiffList({ children, className, framed }: CodeDiffListProps) {
  return (
    <Virtualizer
      className={cn('min-h-0 overflow-auto', framed && 'rounded-lg border border-border', className)}
      contentClassName="flex flex-col *:rounded-none *:border-x-0 *:border-t-0"
    >
      {children}
    </Virtualizer>
  );
}
