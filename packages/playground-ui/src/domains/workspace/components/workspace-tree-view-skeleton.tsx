import { WorkspaceTreeSkeleton } from './workspace-tree';
import { Txt } from '@/ds/components/Txt';

export interface WorkspaceTreeViewSkeletonProps {
  /** Announced while loading, e.g. "Loading workspaces". */
  label?: string;
}

/**
 * `WorkspaceTreeView` before the host knows which workspace to show: the same two panes (files aside, open file) at
 * their default sizes, the aside header, and the file tree as skeleton rows.
 */
export function WorkspaceTreeViewSkeleton({ label = 'Loading workspace' }: WorkspaceTreeViewSkeletonProps) {
  return (
    <div role="status" aria-label={label} className="flex size-full min-h-0 min-w-0 overflow-hidden">
      <div aria-hidden className="flex h-full w-1/4 min-w-50 flex-col border-r border-border">
        <div className="flex h-11 shrink-0 items-center border-b border-border px-3">
          <Txt as="span" variant="label" tone="muted">
            Files
          </Txt>
        </div>
        <div className="px-2 py-1">
          <WorkspaceTreeSkeleton />
        </div>
      </div>
      <div aria-hidden className="flex min-w-0 flex-1 flex-col">
        <div className="h-11 shrink-0 border-b border-border" />
      </div>
    </div>
  );
}
