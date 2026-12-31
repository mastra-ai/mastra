import type { CSSProperties } from 'react';
import { useShimmerDelay } from '@/ds/primitives/shimmer';
import { cn } from '@/lib/utils';

// The corner of what the skeleton stands in for, so the corner doesn't change when the real element arrives.
const skeletonShapeClasses = {
  // A line of text, or what sits in one and shares its corner: a glyph, a figure, a menu row, a small tile.
  line: 'rounded-md',
  // A box inside a card: a chart, a code block, a `CardInset`, a tile in a grid.
  box: 'rounded-lg',
  // A card, or a surface cut like one: a message bubble, a logo tile.
  card: 'rounded-xl',
  // A control or a badge, which this design system draws round-ended: a button, an input, a tab, a chip.
  pill: 'rounded-full',
  // An avatar, a dot, a round icon, an icon button.
  circle: 'rounded-full',
} as const;

// The fill and the band that sweeps it. `subtle` is a translucent rung for a surface that is itself `muted`
// (the composer), where the default fill would vanish into it.
const skeletonToneClasses = {
  default: 'bg-muted before:via-fill-subtle',
  subtle: 'bg-fill-subtle before:via-fill',
} as const;

export type SkeletonShape = keyof typeof skeletonShapeClasses;
export type SkeletonTone = keyof typeof skeletonToneClasses;

export type SkeletonProps = React.HTMLAttributes<HTMLDivElement> & {
  /** What the skeleton stands in for, which sets its corner. Defaults to `line`. The caller sets the size with `className`. */
  shape?: SkeletonShape;
  /** `subtle` for a skeleton on a surface that is itself `muted`, such as the composer. Defaults to `default`. */
  tone?: SkeletonTone;
};

function Skeleton({ className, style, shape = 'line', tone = 'default', ...props }: SkeletonProps) {
  const delay = useShimmerDelay();
  return (
    <div
      data-shape={shape}
      className={cn(
        'relative overflow-hidden',
        skeletonShapeClasses[shape],
        skeletonToneClasses[tone],
        // Shimmer: a light band sweeping across, in step with every other skeleton on the page. It only runs when
        // motion is allowed; with reduced motion the band waits off the left edge and the skeleton holds still.
        'before:absolute before:inset-0',
        'before:-translate-x-full',
        'before:[animation-delay:var(--shimmer-delay)] motion-safe:before:animate-[shimmer_2s_infinite]',
        'before:bg-linear-to-r before:from-transparent before:to-transparent',
        className,
      )}
      style={{ '--shimmer-delay': delay, ...style } as CSSProperties}
      {...props}
    />
  );
}

export { Skeleton };
