import type { ReactNode } from 'react';
import { useWorkspaceContext } from './use-workspace-context';
import { WorkspaceSearchInput } from './workspace-search-input';

/** The search field while searching; the children (the aside title) otherwise. */
export function WorkspaceSearch({ children }: { children: ReactNode }) {
  const { isSearching } = useWorkspaceContext();
  return isSearching ? <WorkspaceSearchInput /> : children;
}
