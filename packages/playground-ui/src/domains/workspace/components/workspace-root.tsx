import { useState } from 'react';
import type { ReactNode } from 'react';
import { ancestorsOf } from '../path';
import { WorkspaceContext } from './use-workspace-context';
import type { WorkspaceEntryRef } from './use-workspace-context';

export interface WorkspaceRootProps {
  /** The open file. The browser is controlled: the parent owns this value. */
  activeFilePath?: string;
  /** Called when the user opens a file, or with `undefined` when a delete closes it; update `activeFilePath`. */
  onActiveFileChange: (path: string | undefined) => void;
  /** Folders (and their contents) where delete and new folder are unavailable. Use `.` for the whole workspace. */
  readOnlyPaths?: string[];
  children: ReactNode;
}

/** Folders the user opened, and folders holding the open file that the user closed. */
interface FolderToggles {
  opened: ReadonlySet<string>;
  closed: ReadonlySet<string>;
}

const isInside = (path: string, folder: string) => folder === '.' || path === folder || path.startsWith(`${folder}/`);

const toggle = (toggles: FolderToggles, folders: string[], open: boolean): FolderToggles => {
  const opened = new Set(toggles.opened);
  const closed = new Set(toggles.closed);
  for (const folder of folders) {
    if (open) {
      opened.add(folder);
      closed.delete(folder);
    } else {
      opened.delete(folder);
      closed.add(folder);
    }
  }
  return { opened, closed };
};

/** Holds what the workspace browser shows: the open file, the open folders and the search. */
export function WorkspaceRoot({
  activeFilePath,
  onActiveFileChange,
  readOnlyPaths = [],
  children,
}: WorkspaceRootProps) {
  const [isSearching, setIsSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [toggles, setToggles] = useState<FolderToggles>(() => ({
    opened: new Set(ancestorsOf(activeFilePath ?? '')),
    closed: new Set(),
  }));

  // The folders holding the open file show open, unless the user closed them.
  const revealed = ancestorsOf(activeFilePath ?? '').filter(folder => !toggles.closed.has(folder));
  const openFolders: ReadonlySet<string> = new Set([...toggles.opened, ...revealed]);
  const setFolderOpen = (path: string, open: boolean) => setToggles(current => toggle(current, [path], open));

  return (
    <WorkspaceContext
      value={{
        activeFilePath,
        // Opening a file opens its folders, and they stay open once another file is opened.
        setActiveFilePath: path => {
          setToggles(current => toggle(current, ancestorsOf(path ?? ''), true));
          onActiveFileChange(path);
        },
        isSearching,
        // Closing the search drops the query so the tree comes back as it was.
        setSearching: searching => {
          setIsSearching(searching);
          if (!searching) setQuery('');
        },
        query,
        setQuery,
        isReadOnly: path => readOnlyPaths.some(folder => isInside(path, folder)),
        openFolders,
        expandedFolders: [...openFolders].filter(path => ancestorsOf(path).every(folder => openFolders.has(folder))),
        setFolderOpen,
        forgetEntry: (entry: WorkspaceEntryRef) => {
          if (activeFilePath && isInside(activeFilePath, entry.path)) onActiveFileChange(undefined);
          if (entry.type === 'directory') setFolderOpen(entry.path, false);
        },
      }}
    >
      {children}
    </WorkspaceContext>
  );
}
