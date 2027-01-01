import type { WorkspaceChange } from '@mastra/client-js';

export function hasTextChanges(change: WorkspaceChange): boolean {
  return !change.binary && (change.additions === undefined || change.additions + (change.deletions ?? 0) > 0);
}
