import type { ReactNode } from 'react';
import { SkeletonRows, SkeletonText } from '@/ds/components/Skeleton';

export interface DataPanelLoadingDataProps {
  /** Announced while loading, e.g. "Loading span details". Text names the status; other content is ignored. */
  children?: ReactNode;
}

/** A data panel's body while it loads: label and value lines where the panel's fields will be. */
export function DataPanelLoadingData({ children }: DataPanelLoadingDataProps) {
  const label = typeof children === 'string' ? children.replace(/[.…]+$/, '') : 'Loading';
  return (
    <SkeletonRows label={label} rows={4} className="gap-3 px-3 py-4">
      <div aria-hidden className="grid gap-1">
        <SkeletonText line="text-caption" className="h-3 w-20" />
        <SkeletonText className="w-2/3" />
      </div>
    </SkeletonRows>
  );
}
