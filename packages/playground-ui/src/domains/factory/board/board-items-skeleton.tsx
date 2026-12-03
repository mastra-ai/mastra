import { BOARD_CARD_LAYOUT_CLASS, BOARD_LIST_ROW_LAYOUT_CLASS } from './board-layout';
import type { BoardLayout } from './board-layout';

import { SkeletonRows } from './skeleton-rows';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { cn } from '@/utils/cn';

export function BoardItemsSkeleton({ label, layout, rows = 3 }: { label: string; layout: BoardLayout; rows?: number }) {
  if (layout === 'list') {
    return (
      <SkeletonRows label={label} rows={rows} className="gap-px">
        <div aria-hidden className={cn(BOARD_LIST_ROW_LAYOUT_CLASS, 'max-sm:min-h-13')}>
          <Skeleton className="size-3.5 shrink-0" />
          <div className="flex min-w-0 items-center justify-between gap-3">
            <Skeleton className="h-3.5 w-3/5 max-w-80" />
            <Skeleton className="h-5 w-16 shrink-0 rounded-full max-sm:hidden" />
          </div>
          <Skeleton className="size-avatar-sm rounded-full max-sm:hidden" />
          <Skeleton className="h-3 w-10" />
        </div>
      </SkeletonRows>
    );
  }

  return (
    <SkeletonRows label={label} rows={rows} className="gap-2.5">
      <div aria-hidden className={BOARD_CARD_LAYOUT_CLASS}>
        <div className="flex flex-col gap-1.5">
          <SkeletonText line="text-meta" className="h-3 w-20" />
          <div className="flex h-5 items-center gap-1.5">
            <Skeleton className="size-4 shrink-0" />
            <Skeleton className="h-3.5 w-3/4" />
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <Skeleton className="h-4 w-36" />
          <Skeleton className="h-4.5 w-9 rounded-full" />
        </div>
        <div className="mt-auto flex items-center justify-between gap-2">
          <Skeleton className="h-control-sm w-20 rounded-full" />
          <div className="flex items-center gap-2">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="size-avatar-sm rounded-full" />
          </div>
        </div>
      </div>
    </SkeletonRows>
  );
}
