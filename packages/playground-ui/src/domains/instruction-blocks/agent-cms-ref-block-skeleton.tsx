import { RefBlockFrame } from './ref-block-frame';
import type { AgentCMSRefBlockFrameProps } from './ref-block-slot-props';
import { Skeleton } from '@/ds/components/Skeleton';

/** A reference to a shared prompt while the host loads the prompt. */
export function AgentCMSRefBlockSkeleton(frame: AgentCMSRefBlockFrameProps) {
  return (
    <RefBlockFrame {...frame}>
      <div role="status" aria-label="Loading prompt block" className="flex flex-col gap-2 py-1">
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-4 w-full" />
      </div>
    </RefBlockFrame>
  );
}
