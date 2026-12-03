import type { CSSProperties } from 'react';
import { useShimmerDelay } from '@/ds/primitives/shimmer';
import { cn } from '@/lib/utils';

/** A loading placeholder block. A `span` (styled as a block), so it is valid inside text like headings and paragraphs. */
function Skeleton({ className, style, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  const delay = useShimmerDelay();
  return (
    <span
      className={cn(
        'relative block overflow-hidden rounded-md bg-muted',
        // Shimmer: a light band sweeping across, in step with every other skeleton on the page.
        'before:absolute before:inset-0',
        'before:-translate-x-full',
        'before:animate-[shimmer_2s_infinite] before:[animation-delay:var(--shimmer-delay)]',
        'motion-reduce:before:animate-none',
        'before:bg-linear-to-r before:from-transparent before:via-fill-subtle before:to-transparent',
        className,
      )}
      style={{ '--shimmer-delay': delay, ...style } as CSSProperties}
      {...props}
    />
  );
}

export { Skeleton };
