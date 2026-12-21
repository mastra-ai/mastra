import { Txt } from '@mastra/playground-ui/components/Txt';

import type { WorkspaceUnavailableReason } from '@internal/factory-contract';
import { WorkspaceUnavailable } from '../WorkspaceUnavailable';

/** No changes to show: either none were found, or the sandbox couldn't be reached (`reason` says why). */
export function ChangesEmptyState({
  workspacePath,
  sandboxRunning,
  reason,
}: {
  workspacePath: string;
  sandboxRunning: boolean;
  reason?: WorkspaceUnavailableReason;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center">
      {sandboxRunning ? (
        <Txt tone="muted" variant="caption">
          No changes
        </Txt>
      ) : (
        <WorkspaceUnavailable workspacePath={workspacePath} reason={reason} />
      )}
    </div>
  );
}
