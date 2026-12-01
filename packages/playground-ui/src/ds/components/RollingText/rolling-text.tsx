import { useRef } from 'react';
import type { ComponentProps } from 'react';

import { useRollingWords } from './use-rolling-words';
import { Shimmer } from '@/ds/components/Shimmer';
import { mergeRefs } from '@/lib/merge-refs';
import { cn } from '@/lib/utils';

export interface RollingTextProps extends ComponentProps<'span'> {
  /** What the text says. A change rolls the old words out and the new ones in. Defaults to `children` when it is text. */
  rollKey?: string;
  /** Rolls only while true, e.g. for a line the reader watched being written. Defaults to true. */
  animate?: boolean;
  /** Sweeps a shimmer over the words while true, and lets it settle when it turns false. */
  shimmer?: boolean;
}

function textOf(children: RollingTextProps['children']): string {
  return typeof children === 'string' || typeof children === 'number' ? String(children) : '';
}

/**
 * Text that changes like a thought: the new words rise into place while the old ones rise and blur away, and the
 * line glides to its new width. Its first words write in from the left. Still under reduced motion.
 */
export function RollingText({
  rollKey,
  animate = true,
  shimmer = false,
  className,
  children,
  ref,
  ...props
}: RollingTextProps) {
  const box = useRef<HTMLSpanElement>(null);
  const said = useRef<HTMLSpanElement>(null);
  useRollingWords(box, said, rollKey ?? textOf(children), animate);

  return (
    <span ref={box} className="relative inline-flex min-w-0 align-bottom">
      <Shimmer
        ref={mergeRefs(said, ref)}
        active={shimmer}
        className={cn('-my-1 min-w-0 py-1 whitespace-nowrap', className)}
        {...props}
      >
        {children}
      </Shimmer>
    </span>
  );
}
