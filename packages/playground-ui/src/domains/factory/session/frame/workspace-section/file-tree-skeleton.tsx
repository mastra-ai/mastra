import { Skeleton, SkeletonRows } from '@/ds/components/Skeleton';
import { cn } from '@/lib/utils';

/** A workspace file list (the tree, the file finder's results) while it loads: rows of an icon and a name. */
export function FileTreeRowsSkeleton({
  label,
  rows = 8,
  className,
}: {
  label: string;
  rows?: number;
  className?: string;
}) {
  return (
    <SkeletonRows label={label} rows={rows} className={cn('gap-0 p-1.5', className)}>
      <div aria-hidden className="flex h-7 w-full min-w-0 items-center gap-1.5 px-1">
        <Skeleton className="size-icon-sm shrink-0 rounded-sm" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    </SkeletonRows>
  );
}
