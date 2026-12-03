import type { ReactNode } from 'react';
import { SkeletonRows, SkeletonText } from '@/ds/components/Skeleton';

export interface DataPanelLoadingDataProps {
  /** A caption shown above the skeleton lines; text also names the loading status (e.g. "Loading span details"). */
  children?: ReactNode;
}

/** A data panel's body while it loads: label and value lines where the panel's fields will be, under any caption passed as children. */
export function DataPanelLoadingData({ children }: DataPanelLoadingDataProps) {
  const label = typeof children === 'string' ? children.replace(/[.…]+$/, '') : 'Loading';
  return (
    <div>
      {children != null && <div className="text-caption text-subtle-foreground px-3 pt-4">{children}</div>}
      <SkeletonRows label={label} rows={4} className="gap-3 px-3 py-4">
        <div aria-hidden className="grid gap-1">
          <SkeletonText line="text-caption" className="h-3 w-20" />
          <SkeletonText className="w-2/3" />
        </div>
      </SkeletonRows>
    </div>
  );
}
