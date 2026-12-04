import { WorkspaceTreeSkeleton } from './workspace-tree';
import { Txt } from '@/ds/components/Txt';

/**
 * `WorkspaceTreeView` before the host knows which workspace to show: the same two panes (files aside, open file) at
 * their default sizes, with the file tree as skeleton rows. Once the view mounts, its tree keeps the same skeleton until
 * the files arrive.
 */
export function WorkspaceTreeViewSkeleton() {
  return (
    <div className="flex size-full min-h-0 min-w-0 overflow-hidden">
      <div className="flex h-full w-1/4 min-w-50 flex-col border-r border-border">
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
          <Txt as="span" variant="label" tone="muted">
            Files
          </Txt>
        </div>
        <WorkspaceTreeSkeleton />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="h-11 shrink-0 border-b border-border" />
      </div>
    </div>
  );
}
