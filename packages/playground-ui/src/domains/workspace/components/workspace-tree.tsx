import { useWorkspaceDirectories, useWorkspaceDirectory } from '@mastra/react/hooks/workspace';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { ROOT_PATH, ancestorsOf, parentOf } from '../path';
import { useWorkspaceContext } from './use-workspace-context';
import type { WorkspaceEntryRef } from './use-workspace-context';
import { WorkspaceError } from './workspace-error';
import { describeWorkspaceError } from './workspace-error-message';
import { WorkspaceNewFolderInput } from './workspace-new-folder-input';
import { FileRow } from './workspace-tree-file-row';
import { FolderRow } from './workspace-tree-folder-row';
import type { WorkspaceTreeRowActions } from './workspace-tree-row-actions';
import { buildWorkspaceTreeRows } from './workspace-tree-rows';
import type { WorkspaceFolderListing } from './workspace-tree-rows';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button/Button';
import { Skeleton } from '@/ds/components/Skeleton/skeleton';
import { SkeletonText } from '@/ds/components/Skeleton/skeleton-text';
import { Txt } from '@/ds/components/Txt/Txt';
import { VirtualTree } from '@/ds/components/VirtualTree/virtual-tree';
import { IconExclamationCircle } from '@/ds/icons/central/IconExclamationCircle';
import { cn } from '@/lib/utils';

const PENDING_LISTING: WorkspaceFolderListing = { isLoading: true };

export function WorkspaceTree() {
  const { workspaceId, activeFilePath, setActiveFilePath, openFolders, setFolderOpen } = useWorkspaceContext();
  const { data, isLoading, error } = useWorkspaceDirectory({ workspaceId: workspaceId, path: ROOT_PATH });
  const openPaths = [...openFolders].filter(path => ancestorsOf(path).every(folder => openFolders.has(folder)));
  const results = useWorkspaceDirectories({ workspaceId, paths: openPaths });
  const [creatingIn, setCreatingIn] = useState<string>();
  const [pendingDelete, setPendingDelete] = useState<WorkspaceEntryRef>();

  if (isLoading) return <WorkspaceTreeSkeleton />;
  // A failed background refetch keeps showing the last listing.
  if (!data) return <WorkspaceError error={error ?? undefined} fallback="Could not load files." className="m-2" />;

  const listings = new Map(
    openPaths.map((path, index): [string, WorkspaceFolderListing] => {
      const result = results[index];
      return [
        path,
        result ? { data: result.data, error: result.error ?? undefined, isLoading: result.isLoading } : PENDING_LISTING,
      ];
    }),
  );
  const rows = buildWorkspaceTreeRows(data, ROOT_PATH, { open: openFolders, listings, creatingIn });
  const rowActions: WorkspaceTreeRowActions = {
    onRequestDelete: setPendingDelete,
    onRequestCreate: path => {
      setFolderOpen(path, true);
      setCreatingIn(path);
    },
  };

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
            return <WorkspaceNewFolderInput parent={row.parent} onDone={() => setCreatingIn(undefined)} />;
          }
          if (row.kind === 'loading') {
            return (
              <span role="status" aria-label={row.label} className="flex min-w-0 items-center gap-1.5">
                <TreeRowSkeleton />
              </span>
            );
          }
          if (row.kind === 'error') {
            return (
              <>
                <IconExclamationCircle className="size-icon-xs shrink-0 text-destructive-foreground" />
                <Txt as="span" variant="caption" tone="muted" className="truncate">
                  {describeWorkspaceError(row.error, 'Could not load folder.')}
                </Txt>
              </>
            );
          }
          return row.entry.type === 'directory' ? (
            <FolderRow row={row} actions={rowActions} />
          ) : (
            <FileRow row={row} actions={rowActions} />
          );
        }}
      />
      <DeleteDialog entry={pendingDelete} onClose={() => setPendingDelete(undefined)} />
    </>
  );
}

const TREE_ROW_WIDTHS = ['w-28', 'w-20', 'w-32', 'w-24', 'w-16'] as const;

/** A tree row's icon and name while they load. */
function TreeRowSkeleton({ width = 'w-24' }: { width?: string }) {
  return (
    <>
      <Skeleton aria-hidden className="size-icon-sm shrink-0 rounded-sm" />
      <SkeletonText line="text-caption" className={cn('h-3', width)} />
    </>
  );
}

/** The file tree while the workspace's root listing loads: rows at the tree's own height, indent and icon size. */
export function WorkspaceTreeSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div role="status" aria-label="Loading files" className="mx-2 min-h-0 flex-1 overflow-hidden pt-2">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} aria-hidden className="flex h-7 min-w-0 items-center gap-1.5 pr-1">
          <span className="size-3 shrink-0" />
          <TreeRowSkeleton width={TREE_ROW_WIDTHS[index % TREE_ROW_WIDTHS.length]} />
        </div>
      ))}
    </div>
  );
}

function DeleteDialog({ entry, onClose }: { entry?: WorkspaceEntryRef; onClose: () => void }) {
  const { workspaceId, activeFilePath, setActiveFilePath, onDelete, setFolderOpen } = useWorkspaceContext();
  const queryClient = useQueryClient();
  const [isDeleting, setIsDeleting] = useState(false);
  const name = entry?.path.split('/').pop();

  const confirm = async () => {
    if (!entry || !onDelete) return;
    setIsDeleting(true);
    try {
      await onDelete(entry);
    } catch {
      // The caller reports the failure; keep the dialog open so the user can retry or cancel.
      return;
    } finally {
      setIsDeleting(false);
    }
    if (activeFilePath === entry.path || activeFilePath?.startsWith(`${entry.path}/`)) setActiveFilePath(undefined);
    if (entry.type === 'directory') setFolderOpen(entry.path, false);
    queryClient.removeQueries({ queryKey: ['workspace', workspaceId, 'fs', 'list', entry.path] });
    await queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'fs', 'list', parentOf(entry.path)] });
    onClose();
  };

  let description: ReactNode = null;
  if (entry) {
    description =
      entry.type === 'directory'
        ? `This permanently deletes the folder "${name}" and everything inside it.`
        : `This permanently deletes "${name}".`;
  }

  return (
    <AlertDialog
      open={entry !== undefined}
      onOpenChange={open => {
        if (!open && !isDeleting) onClose();
      }}
    >
      <AlertDialog.Content>
        <AlertDialog.Header>
          <AlertDialog.Title>Delete {entry?.type === 'directory' ? 'folder' : 'file'}?</AlertDialog.Title>
          <AlertDialog.Description>{description} This action cannot be undone.</AlertDialog.Description>
        </AlertDialog.Header>
        <AlertDialog.Footer>
          <AlertDialog.Cancel disabled={isDeleting}>Cancel</AlertDialog.Cancel>
          <Button variant="destructive" onClick={() => void confirm()} loading={isDeleting}>
            Delete
          </Button>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog>
  );
}
