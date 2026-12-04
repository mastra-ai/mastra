import { SidebarNavLabel } from './sidebar-nav-label';
import { SidebarNavLink } from './sidebar-nav-link';
import { SidebarNavList } from './sidebar-nav-list';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';

export interface SidebarNavSkeletonProps {
  /** Announced while loading, e.g. "Loading sessions". */
  label: string;
  rows?: number;
  /** Rows have a second line, like links with a `description`. */
  description?: boolean;
}

/** One nav row with skeletons in it, the size of a real one. */
export function SidebarNavSkeletonRow({ description = false }: { description?: boolean }) {
  return (
    <SidebarNavLink
      aria-hidden
      className="pointer-events-none"
      render={
        <div>
          <span className="flex h-lh shrink-0 items-center">
            <Skeleton className="size-4 shrink-0 motion-reduce:before:animate-none" />
          </span>
          <SidebarNavLabel
            description={
              description && <SkeletonText line="text-meta" className="h-2.5 w-20 motion-reduce:before:animate-none" />
            }
          >
            <SkeletonText line="text-label" className="h-3 w-3/4 max-w-40 motion-reduce:before:animate-none" />
          </SidebarNavLabel>
        </div>
      }
    />
  );
}

/**
 * A sidebar list while its items load: real nav rows (icon, label, optional description) with skeletons in them.
 * Only for items that come from data; static nav items render for real.
 */
export function SidebarNavSkeleton({ label, rows = 3, description = false }: SidebarNavSkeletonProps) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-px">
      {Array.from({ length: rows }, (_, i) => (
        <SidebarNavList key={i} aria-hidden className="pointer-events-none">
          <SidebarNavSkeletonRow description={description} />
        </SidebarNavList>
      ))}
    </div>
  );
}
