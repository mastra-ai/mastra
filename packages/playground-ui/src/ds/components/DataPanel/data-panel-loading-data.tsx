import { SkeletonRows, SkeletonText } from '@/ds/components/Skeleton';

export interface DataPanelLoadingDataProps {
  /** Announced while loading, e.g. "Loading span details". */
  children?: string;
}

/** A data panel's body while it loads: label and value lines where the panel's fields will be. */
export function DataPanelLoadingData({ children = 'Loading' }: DataPanelLoadingDataProps) {
  return (
    <SkeletonRows label={children.replace(/\.+$/, '')} rows={4} className="gap-3 px-3 py-4">
      <div aria-hidden className="grid gap-1">
        <SkeletonText line="text-caption" className="h-3 w-20" />
        <SkeletonText className="w-2/3" />
      </div>
    </SkeletonRows>
  );
}
