import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';

/** The agent overview (config) panel while the agent loads: its first fields, a label over a control each. */
export function AgentOverviewPanelSkeleton() {
  return (
    <div role="status" aria-label="Loading agent" data-testid="agent-overview-panel-skeleton">
      {['w-16', 'w-20'].map(width => (
        <div key={width} aria-hidden className="flex flex-col gap-3 p-4">
          <SkeletonText line="text-label" className={width} />
          <Skeleton className="h-control-md" />
        </div>
      ))}
    </div>
  );
}

/** One channel row while the channel platforms load: platform icon, name and its Connect action. */
export function AgentChannelRowSkeleton() {
  return (
    <div role="status" aria-label="Loading channels" className="flex items-center gap-3 py-2.5">
      <Skeleton className="size-5" />
      <SkeletonText line="text-body flex-1" className="w-24" />
      <AgentChannelActionSkeleton />
    </div>
  );
}

/** A channel's Connect / Disconnect button while its installations load. */
export function AgentChannelActionSkeleton() {
  return <Skeleton aria-hidden className="h-control-sm w-20" />;
}

/** The working memory panel while it loads: its heading and the editor's box. */
export function WorkingMemorySkeleton() {
  return (
    <div role="status" aria-label="Loading working memory" className="flex flex-col gap-4 p-4">
      <SkeletonText line="text-subheading mb-2" className="w-32" />
      <Skeleton className="h-37.5 rounded-lg" />
    </div>
  );
}

/** The browser view until its first frame arrives: the frame's whole box. */
export function BrowserFrameSkeleton() {
  return <Skeleton role="status" aria-label="Connecting to browser" className="absolute inset-0" />;
}

/** A voice call's recording while it loads: the player's pill. */
export function CallRecordingSkeleton() {
  return <Skeleton role="status" aria-label="Loading recording" className="h-13.5 w-full rounded-full" />;
}

/** The memory sidebar while the agent's memory settings load: a few lines where its sections go. */
export function MemorySidebarSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading memory"
      data-testid="memory-sidebar-skeleton"
      className="flex size-full min-h-0 flex-col gap-2.5 p-3"
    >
      {['w-28', 'w-20', 'w-24', 'w-16'].map(width => (
        <Skeleton key={width} aria-hidden className={`h-3 ${width}`} />
      ))}
    </div>
  );
}
