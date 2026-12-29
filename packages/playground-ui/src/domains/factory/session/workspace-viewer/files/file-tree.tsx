import type { WorkspaceTreeListing } from '@mastra/client-js';
import type { WorkspaceRead } from '@mastra/react/hooks/factory';
import { memo, useEffect } from 'react';

import { Centered, CenteredNote, CenteredSpinner } from '../centered';
import { repositoryProvider } from '../changes/tree/change-tree';
import type { RepositoryProviders } from '../changes/tree/change-tree';
import type { UnavailableRenderer } from '../unavailable-renderer';
import { BrowserEntryContent } from './browser-entry-content';
import { buildBrowserRows, foldersToOpen } from './browser-rows';
import type { BrowserRow } from './browser-rows';
import type { ChangeMarks } from './change-marks';
import { foldersAbove } from './folders-above';
import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';
import { VirtualTree } from '@/ds/components/VirtualTree';

export interface FileTreeProps {
  root: WorkspaceRead<WorkspaceTreeListing>;
  folders: ReadonlyMap<string, WorkspaceRead<WorkspaceTreeListing>>;
  openFolders: Readonly<Record<string, boolean>>;
  onFolderOpenChange: (path: string, open: boolean) => void;
  showHidden: boolean;
  selectedPath?: string;
  /** The file the agent is editing. */
  editedPath?: string;
  marks: ChangeMarks;
  repositoryProviders?: RepositoryProviders;
  onOpenFile: (path: string) => void;
  unavailable: UnavailableRenderer;
}

/** The session's checkouts, read live from its sandbox one folder at a time. */
export const FileTree = memo(function FileTree({
  root,
  folders,
  openFolders,
  onFolderOpenChange,
  showHidden,
  selectedPath,
  editedPath,
  marks,
  repositoryProviders,
  onOpenFile,
  unavailable,
}: FileTreeProps) {
  const state = { open: openFolders, listings: folders, showHidden };
  // A folder holding nothing but another one opens it too, once it is read.
  const toOpen = foldersToOpen(state).join('\0');
  useEffect(() => {
    if (toOpen) toOpen.split('\0').forEach(path => onFolderOpenChange(path, true));
  }, [toOpen, onFolderOpenChange]);

  if (root.status === 'failed') return <CenteredNote tone="destructive">{root.message}</CenteredNote>;
  if (root.status !== 'ready') return <CenteredSpinner />;
  if (!root.value.available) return <Centered>{unavailable(root.value.reason)}</Centered>;
  const rows = buildBrowserRows(root.value, state);
  if (rows.length === 0) return <CenteredNote>No files</CenteredNote>;

  const activate = (row: BrowserRow) => {
    if (row.kind !== 'entry') return;
    const { entry } = row;
    if (entry.type !== 'directory') return onOpenFile(entry.path);
    if (entry.linkedPath === undefined) return onFolderOpenChange(entry.path, !row.expanded);
    // A symlinked folder opens its target and every folder above it.
    [...foldersAbove(entry.linkedPath), entry.linkedPath].forEach(path => onFolderOpenChange(path, true));
  };

  return (
    <VirtualTree
      aria-label="Files"
      rows={rows}
      selectedId={selectedPath}
      onActivate={activate}
      onExpandedChange={(row, expanded) => {
        if (row.kind === 'entry') onFolderOpenChange(row.entry.path, expanded);
      }}
      renderRow={row => {
        if (row.kind === 'loading') return <Spinner size="sm" />;
        if (row.kind !== 'entry') {
          return (
            <Txt as="span" variant="caption" tone={row.kind === 'error' ? 'destructive' : 'muted'} truncate>
              {row.message ?? 'Empty'}
            </Txt>
          );
        }
        const { entry } = row;
        return (
          <BrowserEntryContent
            entry={entry}
            label={row.label}
            expanded={row.expanded}
            provider={
              entry.repository === undefined
                ? undefined
                : (repositoryProvider(repositoryProviders, entry.repository) ?? 'github')
            }
            change={marks.files.get(entry.path)}
            holdsChanges={marks.folders.has(entry.path)}
            edited={entry.path === editedPath}
          />
        );
      }}
    />
  );
});
