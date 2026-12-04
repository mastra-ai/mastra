import type { WorkspaceChangesScope } from '@internal/factory-contract';
import { useWorkspacePatches } from '@mastra/react/hooks/factory';
import { ChangeCounts } from '../ChangeCounts';

interface ChangesTotalsProps {
  workspacePath: string;
  scope: WorkspaceChangesScope;
  visible: boolean;
}

export function ChangesTotals({ workspacePath, scope, visible }: ChangesTotalsProps) {
  const patches = useWorkspacePatches(workspacePath, scope, { enabled: visible });

  if (patches.isLoading) return null;
  const totals = patches.error ? undefined : patches.data;
  // A refresh keeps the last counts on screen until the new ones land.
  return totals?.changes.length ? <ChangeCounts additions={totals.additions} deletions={totals.deletions} /> : null;
}
