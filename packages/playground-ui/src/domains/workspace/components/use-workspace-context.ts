import { createContext, useContext } from 'react';

export interface WorkspaceEntryRef {
  path: string;
  type: 'file' | 'directory';
}

/** Called after the user confirms a deletion. For directories, delete recursively. */
export type WorkspaceDeleteHandler = (entry: WorkspaceEntryRef) => void | Promise<void>;

/** Called with the workspace-relative path of the directory to create. */
export type WorkspaceCreateDirectoryHandler = (path: string) => void | Promise<void>;

/**
 * Called with the path of a directory the user named inline in a tree folder, and that folder. The name may hold
 * slashes, so `parent` is the listing that shows the new directory, not always the parent of `path`.
 */
export type WorkspaceTreeCreateDirectoryHandler = (path: string, parent: string) => void | Promise<void>;

/** What the browser shows: the open file, the open folders and the search. It holds no workspace data. */
export interface WorkspaceContextValue {
  activeFilePath?: string;
  setActiveFilePath: (path: string | undefined) => void;
  isSearching: boolean;
  setSearching: (searching: boolean) => void;
  query: string;
  setQuery: (query: string) => void;
  /** Whether a path is (inside) a read-only folder. */
  isReadOnly: (path: string) => boolean;
  /** Folders the user opened; the active file's parents are added whenever it changes. */
  openFolders: ReadonlySet<string>;
  /** Open folders whose parents are open too: the folders whose contents the tree shows, so the host lists them. */
  expandedFolders: string[];
  setFolderOpen: (path: string, open: boolean) => void;
  /** Drops a deleted entry from the view: closes it if it is a folder, and closes the open file inside it. */
  forgetEntry: (entry: WorkspaceEntryRef) => void;
}

export const WorkspaceContext = createContext<WorkspaceContextValue | undefined>(undefined);

export function useWorkspaceContext() {
  const context = useContext(WorkspaceContext);
  if (!context) throw new Error('Workspace components must be rendered inside <Workspace.Root>');
  return context;
}
