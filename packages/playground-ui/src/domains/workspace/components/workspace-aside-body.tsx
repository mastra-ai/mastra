import type { ReactNode } from 'react';
import { useWorkspaceContext } from './use-workspace-context';
import { WorkspaceSearchPrompt } from './workspace-search-prompt';
import { ScrollArea } from '@/ds/components/ScrollArea';

export interface WorkspaceAsideBodyProps {
  /** The tree, shown while the search is closed. */
  children: ReactNode;
  /** The hits for the typed query. Read it with `useWorkspaceContext().query`; it is never empty here. */
  searchResults?: ReactNode;
}

/** Shows the tree, or the search results while the search is open. */
export function WorkspaceAsideBody({ children, searchResults }: WorkspaceAsideBodyProps) {
  const { isSearching, query } = useWorkspaceContext();
  if (!isSearching) return children;
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="px-2 py-1">{query.trim() ? searchResults : <WorkspaceSearchPrompt />}</div>
    </ScrollArea>
  );
}
