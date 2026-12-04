import type { ReactNode } from 'react';

import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';

/**
 * A board page's full-height empty state (`EmptyState variant="fill"`) while the data that confirms it loads: the
 * icon, which is known, then the title, a two-line description and one action in their places.
 */
export function BoardEmptyStateSkeleton({ label = 'Loading board', icon }: { label?: string; icon: ReactNode }) {
  return (
    <div role="status" aria-label={label} className="flex h-full items-center-safe justify-center-safe">
      <div aria-hidden className="flex max-w-full flex-col items-center justify-center px-4 py-6 text-center">
        <div className="mb-3 max-w-full text-muted-foreground [&>svg]:size-icon-lg">{icon}</div>
        <SkeletonText line="text-subheading" className="w-72 max-w-full" />
        <div className="mt-1.5 flex w-md max-w-full flex-col items-center">
          <SkeletonText line="text-caption" className="h-3 w-full" />
          <SkeletonText line="text-caption" className="h-3 w-2/3" />
        </div>
        <Skeleton className="mt-4 h-control-md w-48 rounded-full" />
      </div>
    </div>
  );
}
