import type { ReactNode } from 'react';
import { SkeletonRows, SkeletonText } from '@/ds/components/Skeleton';

export interface DataPanelLoadingDataProps {
  /** Text names the loading status (e.g. "Loading span details"); other content is shown above the skeleton lines. */
  children?: ReactNode;
}

/** A data panel's body while it loads: label and value lines where the panel's fields will be. */
export function DataPanelLoadingData({ children }: DataPanelLoadingDataProps) {
  const text = typeof children === 'string';
  const rows = (
    <SkeletonRows label={text ? children.replace(/[.…]+$/, '') : 'Loading'} rows={4} className="gap-3 px-3 py-4">
      <div aria-hidden className="grid gap-1">
        <SkeletonText line="text-caption" className="h-3 w-20" />
        <SkeletonText className="w-2/3" />
      </div>
    </SkeletonRows>
  );
  if (text || children == null) return rows;
  return (
    <div>
      <div className="px-3 pt-4 text-caption text-subtle-foreground">{children}</div>
      {rows}
    </div>
  );
}
