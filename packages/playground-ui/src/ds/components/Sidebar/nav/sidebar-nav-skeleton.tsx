import { SidebarNavLabel } from './sidebar-nav-label';
import { SidebarNavLink } from './sidebar-nav-link';
import { SidebarNavList } from './sidebar-nav-list';
import { Skeleton, SkeletonRows, SkeletonText } from '@/ds/components/Skeleton';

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
            <Skeleton className="size-4 shrink-0" />
          </span>
          <SidebarNavLabel description={description && <SkeletonText line="text-meta" className="h-2.5 w-20" />}>
            <SkeletonText line="text-label" className="h-3 w-3/4 max-w-40" />
          </SidebarNavLabel>
        </div>
      }
    />
  );
}

/** A sidebar list while it loads: real nav rows (icon, label, optional description) with skeletons in them. */
export function SidebarNavSkeleton({ label, rows = 3, description = false }: SidebarNavSkeletonProps) {
  return (
    <SkeletonRows label={label} rows={rows} className="gap-px">
      <SidebarNavList aria-hidden className="pointer-events-none">
        <SidebarNavSkeletonRow description={description} />
      </SidebarNavList>
    </SkeletonRows>
  );
}
