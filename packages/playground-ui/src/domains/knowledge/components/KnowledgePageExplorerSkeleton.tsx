import { ActionRow } from '@/ds/components/ActionRow';
import { SearchInput } from '@/ds/components/SearchInput';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { cn } from '@/lib/utils';

const TREE_ROWS = ['w-28', 'w-20', 'w-32', 'w-24', 'w-16', 'w-28', 'w-20', 'w-24'] as const;

/**
 * The Knowledge explorer while its instances and page graph load: the toolbar (view tabs, the search field) and the
 * Pages panel beside the canvas, in the explorer's own layout, with the tabs and the page tree as skeletons.
 */
export function KnowledgePageExplorerSkeleton({ className }: { className?: string }) {
  return (
    <div role="status" aria-label="Loading knowledge" className={cn('flex min-h-0 flex-1 flex-col gap-2', className)}>
      <ActionRow>
        <ActionRow.Start>
          <div aria-hidden className="flex items-center gap-1">
            <Skeleton className="h-control-sm w-18 rounded-full" />
            <Skeleton className="h-control-sm w-16 rounded-full" />
          </div>
          <div className="relative w-64 min-w-0">
            <SearchInput
              label="Search knowledge"
              placeholder="Search pages and notes"
              size="sm"
              disabled
              onValueChange={() => {}}
            />
          </div>
        </ActionRow.Start>
      </ActionRow>
      <div aria-hidden className="relative flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
        <div className="flex min-h-0 w-full flex-1 flex-col gap-0 overflow-hidden rounded-lg border border-border bg-card p-2 lg:w-72 lg:flex-none lg:shrink-0">
          {TREE_ROWS.map((width, index) => (
            <div key={index} className="flex h-7 items-center gap-1.5 px-1">
              <Skeleton className="size-icon-sm shrink-0 rounded-sm" />
              <SkeletonText line="text-caption" className={width} />
            </div>
          ))}
        </div>
        <div className="relative hidden min-h-0 min-w-0 flex-1 rounded-xl border border-border bg-background lg:block" />
      </div>
    </div>
  );
}
