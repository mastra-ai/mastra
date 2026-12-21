import { Skeleton } from '@/ds/components/Skeleton';

/** The block's text while the host loads it. */
export function PromptBlockEditContentSkeleton() {
  return (
    <div role="status" aria-label="Loading content" className="flex h-full flex-col gap-3 px-4">
      <Skeleton className="h-5 w-1/3" />
      <Skeleton shape="box" className="h-64 w-full" />
    </div>
  );
}
