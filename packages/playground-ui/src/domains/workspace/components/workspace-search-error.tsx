import { WorkspaceError } from './workspace-error';

export interface WorkspaceSearchErrorProps {
  /** Why the search failed. */
  error: Error;
}

export function WorkspaceSearchError({ error }: WorkspaceSearchErrorProps) {
  return <WorkspaceError error={error} fallback="Search failed." className="m-2" />;
}
