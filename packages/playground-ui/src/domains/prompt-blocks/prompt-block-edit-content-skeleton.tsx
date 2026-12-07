import { AgentEditLayout } from './edit-layout';
import { Skeleton } from '@/ds/components/Skeleton';

/** The edit page's body while the picked version loads. */
export function PromptBlockEditContentSkeleton() {
  return (
    <AgentEditLayout
      leftSlot={
        <div className="flex w-80 flex-col gap-4 p-4">
          <Skeleton className="h-5 w-1/2" />
          <Skeleton shape="pill" className="h-control-md w-full" />
          <Skeleton shape="box" className="h-20 w-full" />
        </div>
      }
    >
      <div role="status" aria-label="Loading version" className="flex flex-col gap-3 px-4">
        <Skeleton className="h-5 w-1/3" />
        <Skeleton shape="box" className="h-64 w-full" />
      </div>
    </AgentEditLayout>
  );
}
