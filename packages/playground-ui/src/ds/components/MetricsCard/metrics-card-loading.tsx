import { ChartSkeleton } from '@/ds/components/ChartSkeleton';
import { SkeletonRows } from '@/ds/components/Skeleton';
import { cn } from '@/lib/utils';

export interface MetricsCardLoadingProps {
  /** The shape the card will show: a bar or line chart, or table rows. */
  kind?: 'bar' | 'line' | 'table';
  className?: string;
}

/** A metrics card's body while its data loads, in the shape of what it will show. */
export function MetricsCardLoading({ kind = 'bar', className }: MetricsCardLoadingProps) {
  if (kind === 'table') {
    return (
      <SkeletonRows label="Loading table" rows={5} rowClassName="h-4 w-full" className={cn('gap-4 py-2', className)} />
    );
  }
  return <ChartSkeleton kind={kind} height="fill" className={className} />;
}
