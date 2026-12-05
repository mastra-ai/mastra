import { BoardItemsSkeleton } from './board-items-skeleton';
import type { BoardLayout } from './board-layout';
import {
  BOARD_LIST_GROUP_HEADER_LAYOUT_CLASS,
  BOARD_LIST_GROUP_HEADER_SURFACE_CLASS,
  BOARD_SCROLL_SURFACE_CLASS,
} from './board-layout';
import { BoardViewControlsLayout } from './board-view-controls-layout';
import { Skeleton } from '@/ds/components/Skeleton';
import { cn } from '@/lib/utils';

/** The catalog loads before phase names exist; keep the board's frame and selected layout. */
export function BoardLoadingSkeleton({ layout }: { layout: BoardLayout }) {
  return (
    <div role="status" aria-label="Loading boards" className={BOARD_SCROLL_SURFACE_CLASS}>
      <div
        aria-hidden
        className={cn('flex min-h-full min-w-full flex-col gap-3', layout === 'board' ? 'w-max' : 'w-full')}
      >
        <div className="flex flex-col gap-3 pb-4">
          <div className="flex w-[100cqw] px-4 pt-4">
            <BoardToolbarSkeleton />
          </div>
          {layout === 'board' && (
            <div className="flex items-start gap-2 px-4 lg:gap-3">
              {Array.from({ length: 3 }, (_, index) => (
                <div key={index} className="flex h-8 w-80 shrink-0 items-center gap-2">
                  <Skeleton className="size-4 shrink-0 motion-reduce:before:animate-none" />
                  <Skeleton className="h-3.5 w-24 motion-reduce:before:animate-none" />
                  <Skeleton className="h-6 w-12 rounded-full motion-reduce:before:animate-none" />
                </div>
              ))}
            </div>
          )}
        </div>
        <div className={cn('flex gap-2 px-4 pb-4 lg:gap-3', layout === 'list' && 'flex-col gap-4 lg:gap-4')}>
          {Array.from({ length: 3 }, (_, index) => (
            <div key={index} className={cn('flex flex-col', layout === 'board' && 'w-80 shrink-0')}>
              {layout === 'list' && (
                <div className={cn(BOARD_LIST_GROUP_HEADER_LAYOUT_CLASS, BOARD_LIST_GROUP_HEADER_SURFACE_CLASS)}>
                  <Skeleton className="size-3.5 shrink-0 motion-reduce:before:animate-none" />
                  <Skeleton className="size-4 shrink-0 motion-reduce:before:animate-none" />
                  <Skeleton className="h-3.5 w-24 motion-reduce:before:animate-none" />
                  <Skeleton className="h-4 w-5 motion-reduce:before:animate-none" />
                  <Skeleton className="ml-auto size-control-sm shrink-0 rounded-full motion-reduce:before:animate-none" />
                </div>
              )}
              <BoardItemsSkeleton label="Loading board items" layout={layout} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The board's toolbar while the board loads: its views, search and actions as placeholders. */
export function BoardToolbarSkeleton() {
  return (
    <BoardViewControlsLayout
      views={
        <>
          <div className="flex items-center gap-1.5">
            <Skeleton className="h-control-sm w-20 rounded-full motion-reduce:before:animate-none" />
            <Skeleton className="size-control-sm rounded-full motion-reduce:before:animate-none" />
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Skeleton className="h-control-sm w-13.5 rounded-full motion-reduce:before:animate-none" />
            <Skeleton className="size-control-sm rounded-full motion-reduce:before:animate-none" />
          </div>
        </>
      }
      search={
        <Skeleton className="h-control-sm w-48 max-w-full flex-1 rounded-full motion-reduce:before:animate-none max-sm:min-w-0" />
      }
      aside={<Skeleton className="size-control-sm rounded-full motion-reduce:before:animate-none" />}
    />
  );
}
