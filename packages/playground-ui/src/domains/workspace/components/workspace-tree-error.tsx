import { WorkspaceError } from './workspace-error';

export interface WorkspaceTreeErrorProps {
  /** Why the top-level entries could not be listed. */
  error: Error;
}

export function WorkspaceTreeError({ error }: WorkspaceTreeErrorProps) {
  return <WorkspaceError error={error} fallback="Could not load files." className="m-2" />;
}
