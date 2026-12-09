import { WorkspaceError } from './workspace-error';

export interface WorkspaceFileErrorProps {
  /** Why the open file could not be read. */
  error: Error;
}

export function WorkspaceFileError({ error }: WorkspaceFileErrorProps) {
  return <WorkspaceError error={error} fallback="Could not load file." className="m-4" />;
}
