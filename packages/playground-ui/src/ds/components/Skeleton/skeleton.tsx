import type { CSSProperties } from 'react';
import { useShimmerDelay } from '@/ds/primitives/shimmer';
import { cn } from '@/lib/utils';

// The corner of what the skeleton stands in for: a line of text, a box inside a card (a chart, a code
// block, `CardInset`), or an avatar.
const skeletonShapeClasses = {
  line: 'rounded-md',
  box: 'rounded-lg',
  circle: 'rounded-full',
} as const;

export type SkeletonShape = keyof typeof skeletonShapeClasses;

export type SkeletonProps = React.HTMLAttributes<HTMLDivElement> & {
  /** Defaults to `line`. The caller sets the size with `className`. */
  shape?: SkeletonShape;
};

function Skeleton({ className, style, shape = 'line', ...props }: SkeletonProps) {
  const delay = useShimmerDelay();
  return (
    <div
      data-shape={shape}
      className={cn(
        'relative overflow-hidden bg-muted',
        skeletonShapeClasses[shape],
        // Shimmer: a light band sweeping across, in step with every other skeleton on the page.
        'before:absolute before:inset-0',
        'before:-translate-x-full',
        'before:animate-[shimmer_2s_infinite] before:[animation-delay:var(--shimmer-delay)]',
        'before:bg-linear-to-r before:from-transparent before:via-fill-subtle before:to-transparent',
        className,
      )}
      style={{ '--shimmer-delay': delay, ...style } as CSSProperties}
      {...props}
    />
  );
}

export { Skeleton };
