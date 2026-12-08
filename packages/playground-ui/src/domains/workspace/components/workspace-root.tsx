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

/** The open folders, as of the last time the user opened a file or a folder. */
interface OpenFolders {
  folders: ReadonlySet<string>;
  /** The open file at that time. */
  file?: string;
}

const isInside = (path: string, folder: string) => folder === '.' || path === folder || path.startsWith(`${folder}/`);

/** A file opened since then from outside the browser (a link, back or forward) shows inside its folders. */
const openFoldersFor = (state: OpenFolders, activeFilePath?: string): ReadonlySet<string> =>
  state.file === activeFilePath ? state.folders : new Set([...state.folders, ...ancestorsOf(activeFilePath ?? '')]);

const toggle = (folders: ReadonlySet<string>, paths: string[], open: boolean): ReadonlySet<string> => {
  const next = new Set(folders);
  for (const path of paths) {
    if (open) next.add(path);
    else next.delete(path);
  }
  return next;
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
  const [state, setState] = useState<OpenFolders>(() => ({
    folders: new Set(ancestorsOf(activeFilePath ?? '')),
    file: activeFilePath,
  }));
  const openFolders = openFoldersFor(state, activeFilePath);

  // Each change starts from the folders shown now, so the folders a file opened from outside showed stay open.
  const setFolderOpen = (path: string, open: boolean) =>
    setState(current => ({
      folders: toggle(openFoldersFor(current, activeFilePath), [path], open),
      file: activeFilePath,
    }));

  return (
    <WorkspaceContext
      value={{
        activeFilePath,
        // Opening a file opens its folders, and they stay open once another file is opened.
        setActiveFilePath: path => {
          setState(current => ({
            folders: toggle(openFoldersFor(current, activeFilePath), ancestorsOf(path ?? ''), true),
            file: path,
          }));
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
