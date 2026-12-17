import { ROOT_PATH } from '@mastra/playground-ui/domains/workspace/path';
import { is404NotFoundError } from '@mastra/react/hooks/query';
import { useWorkspaceDirectory } from '@mastra/react/hooks/workspace';
import type { ReactNode } from 'react';
import { useWorkspaceId } from './workspace-id-context';

export interface WorkspaceEmptyGateProps {
  /** Shown instead of the browser when the workspace has no files, or no root folder yet. */
  empty: ReactNode;
  children: ReactNode;
}

/** Swaps the browser for one empty state while the workspace has nothing to browse. */
export function WorkspaceEmptyGate({ empty, children }: WorkspaceEmptyGateProps) {
  const workspaceId = useWorkspaceId();
  const { data, error } = useWorkspaceDirectory({ workspaceId, path: ROOT_PATH });
  // A root folder that doesn't exist yet is an empty workspace, not a failure.
  const isEmpty = data ? data.length === 0 : is404NotFoundError(error);
  return isEmpty ? empty : children;
}
