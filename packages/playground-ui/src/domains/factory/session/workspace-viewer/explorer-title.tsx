import type { WorkspaceChangesScope, WorkspaceChangePatches } from '@mastra/client-js';
import type { WorkspaceRead } from '@mastra/react/hooks/factory';

import { splitPath } from '../frame/workspace-section/changes-overview';
import { ChangeCounts } from './changes/change-counts';
import { ChangesScopeMenu } from './changes/header/changes-scope-menu';
import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';

/** The file on screen: its name, then the folder it is in. */
export function FileTitle({ path }: { path: string }) {
  const { name, directory } = splitPath(path);
  return (
    <span className="flex h-control-sm min-w-0 items-center gap-2" title={path}>
      <Txt as="span" variant="body-sm" tone="ink" truncate className="max-w-full shrink-0">
        {name}
      </Txt>
      <Txt as="span" variant="body-sm" tone="muted" truncate className="min-w-0">
        {directory}
      </Txt>
    </span>
  );
}

/** Which changes are on screen; `counted` adds how many lines they add and remove. */
export function ChangesTitle({
  scope,
  onScopeChange,
  patches,
  counted,
}: {
  scope: WorkspaceChangesScope;
  onScopeChange: (scope: WorkspaceChangesScope) => void;
  patches: WorkspaceRead<WorkspaceChangePatches>;
  counted: boolean;
}) {
  const read = patches.status === 'ready' ? patches : undefined;
  return (
    <span className="flex h-control-sm min-w-0 items-center gap-1">
      <ChangesScopeMenu scope={scope} onScopeChange={onScopeChange} />
      {counted && read?.value.changes.length ? (
        <ChangeCounts additions={read.value.additions} deletions={read.value.deletions} />
      ) : null}
      {read?.refreshing ? <Spinner size="sm" /> : null}
    </span>
  );
}
