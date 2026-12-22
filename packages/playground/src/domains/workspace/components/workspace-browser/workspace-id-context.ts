import { createContext, useContext } from 'react';

/** The workspace the browser shows, for the parts that read it. */
export const WorkspaceIdContext = createContext<string | undefined>(undefined);

export function useWorkspaceId() {
  const workspaceId = useContext(WorkspaceIdContext);
  if (workspaceId === undefined) throw new Error('Workspace browser parts must be rendered inside <WorkspaceBrowser>');
  return workspaceId;
}
