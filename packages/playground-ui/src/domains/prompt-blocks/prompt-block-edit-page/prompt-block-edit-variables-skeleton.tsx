import { PromptBlockEditVariablesSection } from './prompt-block-edit-variables-section';
import { Skeleton } from '@/ds/components/Skeleton';

/** The block's variables while the host loads them. */
export function PromptBlockEditVariablesSkeleton() {
  return (
    <PromptBlockEditVariablesSection>
      <div role="status" aria-label="Loading variables">
        <Skeleton shape="pill" className="h-control-md w-32" />
      </div>
    </PromptBlockEditVariablesSection>
  );
}
