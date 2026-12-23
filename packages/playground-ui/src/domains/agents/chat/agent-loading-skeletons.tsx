import { Skeleton } from '@/ds/components/Skeleton';
export function ChatMessagesLoadingSkeleton() {
  return (
    <div className="min-h-0 space-y-4 overflow-hidden pt-4">
      <div className="flex justify-start">
        <Skeleton shape="card" className="h-10 w-2/3" />
      </div>
      <div className="flex justify-end">
        <Skeleton shape="card" className="h-12 w-3/5" />
      </div>
      <div className="flex justify-start">
        <div className="w-4/5 space-y-2">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      </div>
    </div>
  );
}

export function AgentChatLoadingSkeleton() {
  return (
    <div className="grid size-full min-h-0 overflow-hidden p-4 md:px-8">
      <div className="mx-auto grid size-full min-h-0 max-w-[80ch] grid-rows-[1fr_auto]">
        <ChatMessagesLoadingSkeleton />
        <ComposerLoadingSkeleton />
      </div>
    </div>
  );
}

export function ComposerLoadingSkeleton() {
  return (
    <div className="rounded-3xl border border-border bg-background p-3">
      <Skeleton className="h-5 w-1/2" />
      <div className="mt-4 flex items-center justify-between">
        <Skeleton shape="pill" className="h-control-md w-24" />
        <Skeleton shape="circle" className="size-control-md" />
      </div>
    </div>
  );
}

// Mirrors the /new landing silhouette (greeting, centered composer, prompt cards) so the
// page resolves in place instead of jumping from a docked-chat skeleton.
export function AgentLandingLoadingSkeleton() {
  return (
    <div
      className="flex size-full min-h-0 flex-col items-center justify-center p-4 md:px-8"
      data-testid="agent-landing-skeleton"
      aria-busy="true"
    >
      <div className="flex w-full max-w-[80ch] flex-col gap-6">
        <div className="flex flex-col items-center gap-4">
          <Skeleton shape="circle" className="size-avatar-lg" />
          <Skeleton className="h-7 w-2/3" />
        </div>
        <ComposerLoadingSkeleton />
        <div className="flex flex-col gap-1 px-3">
          <Skeleton shape="pill" className="h-control-md w-2/3" />
          <Skeleton shape="pill" className="h-control-md w-1/2" />
          <Skeleton shape="pill" className="h-control-md w-3/5" />
        </div>
      </div>
    </div>
  );
}
