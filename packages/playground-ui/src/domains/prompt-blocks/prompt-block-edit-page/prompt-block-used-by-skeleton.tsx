import { Skeleton } from '@/ds/components/Skeleton';

/** The agents that use a prompt block, while they load. */
export function PromptBlockUsedBySkeleton() {
  return (
    <div role="status" aria-label="Loading agents" className="flex flex-col gap-1.5">
      <Skeleton className="h-7 w-full" />
      <Skeleton className="h-7 w-2/3" />
    </div>
  );
}
