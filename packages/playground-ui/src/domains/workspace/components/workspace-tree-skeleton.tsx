import { Skeleton } from '@/ds/components/Skeleton/skeleton';

/** Holds the tree's place while the host lists the top-level entries. Bars line up with the rows' icons. */
export function WorkspaceTreeSkeleton() {
  return (
    <div
      data-testid="workspace-tree-skeleton"
      aria-busy="true"
      className="flex flex-col gap-2 py-2 pl-[calc(var(--spacing)*3+var(--spacing)*1.5)]"
    >
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-4 w-1/2" />
      <Skeleton className="h-4 w-2/3" />
    </div>
  );
}
