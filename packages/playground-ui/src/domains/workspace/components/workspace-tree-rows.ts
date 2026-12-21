import type { WorkspaceFsListResponse } from '@mastra/client-js';
import { joinPath } from '../path';
import type { VirtualTreeRow } from '@/ds/components/VirtualTree/virtual-tree';

export type WorkspaceEntry = WorkspaceFsListResponse['entries'][number];

/** What the host has of an open folder's contents: still loading, failed with nothing to show, or its entries. */
export type WorkspaceFolderListing =
  | { status: 'pending' }
  | { status: 'error'; error: Error }
  | { status: 'loaded'; entries: WorkspaceEntry[] };

export type WorkspaceEntryRow = VirtualTreeRow & {
  kind: 'entry';
  path: string;
  entry: WorkspaceEntry;
  /** The folder is open and its listing hasn't arrived yet. */
  pending: boolean;
};
type InputRow = VirtualTreeRow & { kind: 'input'; parent: string };
type ErrorRow = VirtualTreeRow & { kind: 'error'; error: Error };
export type WorkspaceTreeRow = WorkspaceEntryRow | InputRow | ErrorRow;

interface TreeState {
  open: ReadonlySet<string>;
  listings: ReadonlyMap<string, WorkspaceFolderListing>;
  creatingIn?: string;
}

/** Flattens the visible part of the tree into rows: open folders' entries, the new-folder field, failed listings. */
export function buildWorkspaceTreeRows(root: WorkspaceEntry[], rootPath: string, state: TreeState) {
  const rows: WorkspaceTreeRow[] = [];

  const addLevel = (entries: WorkspaceEntry[], parent: string, level: number, failure?: Error) => {
    const creating = state.creatingIn === parent;
    const offset = creating ? 1 : 0;
    const setSize = entries.length + offset + (failure ? 1 : 0);
    if (creating) rows.push({ kind: 'input', id: `${parent}/\0new`, parent, level, posInSet: 1, setSize });
    entries.forEach((entry, index) => {
      const path = joinPath(parent, entry.name);
      const place = { id: path, path, entry, level, posInSet: index + 1 + offset, setSize };
      if (entry.type !== 'directory') {
        rows.push({ kind: 'entry', ...place, pending: false });
        return;
      }
      const expanded = state.open.has(path);
      const listing = expanded ? state.listings.get(path) : undefined;
      rows.push({ kind: 'entry', ...place, expanded, pending: listing?.status === 'pending' });
      if (!listing) return;
      // A folder still loading has no entries yet, but can already hold the new-folder field.
      if (listing.status === 'error') addLevel([], path, level + 1, listing.error);
      else addLevel(listing.status === 'loaded' ? listing.entries : [], path, level + 1);
    });
    if (failure) {
      rows.push({ kind: 'error', id: `${parent}/\0error`, error: failure, level, posInSet: setSize, setSize });
    }
  };

  addLevel(root, rootPath, 0);
  return rows;
}
