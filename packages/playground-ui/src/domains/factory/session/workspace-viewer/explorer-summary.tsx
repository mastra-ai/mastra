import type { WorkspaceChangePatches } from '@mastra/client-js';
import type { WorkspaceRead } from '@mastra/react/hooks/factory';

import { LineCounts } from './changes/change-counts';
import type { WorkspaceView } from './use-workspace-viewer-state';
import { Button } from '@/ds/components/Button';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { pluralize } from '@/lib/string';

function ChangedFiles({ patches }: { patches: WorkspaceRead<WorkspaceChangePatches> }) {
  if (patches.status === 'idle' || patches.status === 'pending') {
    return <Skeleton role="status" aria-label="Loading changes" className="h-3 w-20" />;
  }
  if (patches.status === 'failed' || !patches.value.available) {
    return (
      <Txt as="span" variant="body-sm" tone="muted" truncate>
        Changes unavailable
      </Txt>
    );
  }
  const { changes, additions, deletions } = patches.value;
  return (
    <>
      <Txt as="span" variant="body-sm" tone={changes.length > 0 ? 'ink' : 'muted'} truncate>
        {changes.length > 0 ? pluralize(changes.length, 'file') : 'No changes'}
      </Txt>
      <LineCounts additions={additions} deletions={deletions} />
    </>
  );
}

/** What the branch changed, over the tree, and the way between the files and their diffs. */
export function ExplorerSummary({
  view,
  patches,
  onViewChange,
}: {
  view: Exclude<WorkspaceView, 'overview'>;
  patches: WorkspaceRead<WorkspaceChangePatches>;
  onViewChange: (view: Exclude<WorkspaceView, 'overview'>) => void;
}) {
  return (
    <div className="flex h-control-sm min-w-0 flex-1 items-center gap-2 ps-2">
      <ChangedFiles patches={patches} />
      <Button
        variant="ghost"
        size="sm"
        className="ml-auto shrink-0"
        onClick={() => onViewChange(view === 'files' ? 'changes' : 'files')}
      >
        {view === 'files' ? 'Show changes' : 'Show files'}
      </Button>
    </div>
  );
}
