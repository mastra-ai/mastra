import { useState } from 'react';
import { ROOT_PATH } from '../path';
import { useWorkspaceContext } from './use-workspace-context';
import type {
  WorkspaceDeleteHandler,
  WorkspaceEntryRef,
  WorkspaceTreeCreateDirectoryHandler,
} from './use-workspace-context';
import { WorkspaceDeleteDialog } from './workspace-delete-dialog';
import { WorkspaceNewFolderInput } from './workspace-new-folder-input';
import { ErrorRow } from './workspace-tree-error-row';
import { FileRow } from './workspace-tree-file-row';
import { FolderRow } from './workspace-tree-folder-row';
import { buildWorkspaceTreeRows } from './workspace-tree-rows';
import type { WorkspaceEntry, WorkspaceFolderListing } from './workspace-tree-rows';
import { VirtualTree } from '@/ds/components/VirtualTree/virtual-tree';

export interface WorkspaceTreeProps {
  /** The workspace's top-level entries. */
  root: WorkspaceEntry[];
  /** What the host has of each folder in `expandedFolders`, by path. */
  listings: ReadonlyMap<string, WorkspaceFolderListing>;
  /** Deletes an entry once the user confirms. Omit to offer no delete. */
  onDelete?: WorkspaceDeleteHandler;
  /** Creates the folder named inline in a tree folder. Omit to offer no new folder. */
  onCreateDirectory?: WorkspaceTreeCreateDirectoryHandler;
}

/** The workspace's files as a tree. Opening folders asks the host, through `expandedFolders`, for their listings. */
export function WorkspaceTree({ root, listings, onDelete, onCreateDirectory }: WorkspaceTreeProps) {
  const { activeFilePath, setActiveFilePath, openFolders, setFolderOpen } = useWorkspaceContext();
  const [creatingIn, setCreatingIn] = useState<string>();
  const [pendingDelete, setPendingDelete] = useState<WorkspaceEntryRef>();

  const rows = buildWorkspaceTreeRows(root, ROOT_PATH, { open: openFolders, listings, creatingIn });
  const onRequestDelete = onDelete ? setPendingDelete : undefined;
  const onRequestCreate = onCreateDirectory
    ? (path: string) => {
        setFolderOpen(path, true);
        setCreatingIn(path);
      }
    : undefined;

  return (
    <>
      <VirtualTree
        aria-label="Workspace files"
        rows={rows}
        selectedId={activeFilePath}
        onActivate={row => {
          if (row.kind !== 'entry') return;
          if (row.expanded === undefined) setActiveFilePath(row.path);
          else setFolderOpen(row.path, !row.expanded);
        }}
        onExpandedChange={(row, expanded) => {
          if (row.kind === 'entry') setFolderOpen(row.path, expanded);
        }}
        renderRow={row => {
          if (row.kind === 'input') {
            return onCreateDirectory ? (
              <WorkspaceNewFolderInput
                parent={row.parent}
                onCreateDirectory={onCreateDirectory}
                onDone={() => setCreatingIn(undefined)}
              />
            ) : null;
          }
          if (row.kind === 'error') return <ErrorRow error={row.error} />;
          return row.entry.type === 'directory' ? (
            <FolderRow row={row} onRequestDelete={onRequestDelete} onRequestCreate={onRequestCreate} />
          ) : (
            <FileRow row={row} onRequestDelete={onRequestDelete} />
          );
        }}
      />
      {onDelete ? (
        <WorkspaceDeleteDialog entry={pendingDelete} onDelete={onDelete} onClose={() => setPendingDelete(undefined)} />
      ) : null}
    </>
  );
}
