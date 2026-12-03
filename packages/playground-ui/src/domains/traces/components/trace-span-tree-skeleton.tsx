import { SPAN_TREE_INDENT, SPAN_TREE_PAD_Y } from './span-tree-rail';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { cn } from '@/lib/utils';

/** `[depth, name width]` per row: a root span, then a couple of nested levels, like a typical agent run. */
const ROWS: Array<[number, string]> = [
  [0, 'w-11/20'],
  [1, 'w-2/5'],
  [1, 'w-3/5'],
  [2, 'w-7/20'],
  [2, 'w-1/2'],
  [1, 'w-9/20'],
  [2, 'w-3/10'],
  [1, 'w-13/20'],
];

export interface TraceSpanTreeSkeletonProps {
  className?: string;
}

/**
 * Same boxes as the resolved tree — one `TimelineNameCol` row per span
 * (24px per level, badge centred on the name line, body-sm name stacked over the caption duration, `w-8` toggle slot) —
 * so nothing jumps when the spans land.
 */
export function TraceSpanTreeSkeleton({ className }: TraceSpanTreeSkeletonProps) {
  return (
    <div role="status" aria-label="Loading spans" className={cn('grid gap-y-px pb-1', className)}>
      {ROWS.map(([depth, width], idx) => (
        <div key={idx} className="flex pl-1" style={{ paddingBlock: SPAN_TREE_PAD_Y }}>
          <div className="flex min-w-0 flex-1" style={{ paddingLeft: depth * SPAN_TREE_INDENT }}>
            <div className="flex h-5 w-6 shrink-0 items-center justify-center">
              <Skeleton className="size-5 rounded-md" />
            </div>
            <div className="flex min-w-0 flex-1 flex-col pl-2">
              <SkeletonText className={cn('h-3', width)} />
              <SkeletonText line="text-caption" className="h-2.5 w-10" />
            </div>
          </div>
          <div className="w-8 shrink-0" />
        </div>
      ))}
    </div>
  );
}
