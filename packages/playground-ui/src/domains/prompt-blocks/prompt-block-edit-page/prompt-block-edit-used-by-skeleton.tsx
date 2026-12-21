import { PromptBlockEditUsedBySection } from './prompt-block-edit-used-by-section';
import { Skeleton } from '@/ds/components/Skeleton';

/** The agents that use the prompt block, while the host loads them. */
export function PromptBlockEditUsedBySkeleton() {
  return (
    <PromptBlockEditUsedBySection>
      <div role="status" aria-label="Loading agents" className="flex flex-col gap-1.5">
        <Skeleton className="h-7 w-full" />
        <Skeleton className="h-7 w-2/3" />
      </div>
    </PromptBlockEditUsedBySection>
  );
}
