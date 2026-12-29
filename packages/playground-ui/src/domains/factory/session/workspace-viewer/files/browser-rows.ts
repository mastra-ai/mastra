import type { WorkspaceTreeEntry, WorkspaceTreeListing } from '@mastra/client-js';
import type { WorkspaceRead } from '@mastra/react/hooks/factory';

import { foldersAbove } from './folders-above';
import type { VirtualTreeRow } from '@/ds/components/VirtualTree';

export type BrowserEntryRow = VirtualTreeRow & {
  kind: 'entry';
  entry: WorkspaceTreeEntry;
  /** The entry's name, led by the folders that hold nothing but it: `react/src`. */
  label: string;
};
type MessageRow = VirtualTreeRow & { kind: 'loading' | 'error' | 'empty'; message?: string };
export type BrowserRow = BrowserEntryRow | MessageRow;

type FolderListings = ReadonlyMap<string, WorkspaceRead<WorkspaceTreeListing>>;

interface BrowserTreeState {
  open: Readonly<Record<string, boolean>>;
  listings: FolderListings;
  showHidden: boolean;
}

export const isHiddenPath = (path: string) => path.split('/').some(segment => segment.startsWith('.'));

/** Dotfiles and dot-folders, hidden unless the viewer asks for them. */
function isHidden(entry: WorkspaceTreeEntry): boolean {
  return entry.name.startsWith('.');
}

export function isOpenAndShown(path: string, { open, showHidden }: Omit<BrowserTreeState, 'listings'>) {
  if (!open[path]) return false;
  if (!showHidden && isHiddenPath(path)) return false;
  return foldersAbove(path).every(folder => open[folder]);
}

/** A symlinked folder opens its target instead, so it is no folder of its own. */
const isFolder = (entry: WorkspaceTreeEntry) => entry.type === 'directory' && entry.linkedPath === undefined;

const shownEntries = (listing: WorkspaceTreeListing, showHidden: boolean) =>
  listing.entries.filter(entry => showHidden || !isHidden(entry));

function onlyFolder(folder: string, { listings, showHidden }: Omit<BrowserTreeState, 'open'>) {
  const listing = listings.get(folder);
  if (listing?.status !== 'ready') return undefined;
  const [only, ...others] = shownEntries(listing.value, showHidden);
  return only && others.length === 0 && isFolder(only) ? only : undefined;
}

/** Folders the tree opens by itself: the only thing in an open one, unless the reader closed it. */
export function foldersToOpen(state: BrowserTreeState): string[] {
  return [...state.listings.keys()].flatMap(folder => {
    const only = onlyFolder(folder, state);
    return only && !(only.path in state.open) ? [only.path] : [];
  });
}

export function buildBrowserRows(root: WorkspaceTreeListing, state: BrowserTreeState): BrowserRow[] {
  const rows: BrowserRow[] = [];

  const addLevel = (entries: WorkspaceTreeEntry[], level: number) => {
    entries.forEach((first, index) => {
      let entry = first;
      let label = first.name;
      // A repository keeps a row of its own.
      while (first.repository === undefined && isFolder(entry) && state.open[entry.path]) {
        const only = onlyFolder(entry.path, state);
        if (!only) break;
        entry = only;
        label = `${label}/${only.name}`;
      }
      const expanded = isFolder(entry) ? (state.open[entry.path] ?? false) : undefined;
      rows.push({
        kind: 'entry',
        // The folder it starts at: the row stays the same one, focus included, as folders join its label.
        id: first.path,
        entry,
        label,
        expanded,
        level,
        posInSet: index + 1,
        setSize: entries.length,
      });
      if (expanded) addChildren(entry.path, level + 1);
    });
  };

  const addChildren = (path: string, level: number) => {
    const place = { level, posInSet: 1, setSize: 1 };
    const listing = state.listings.get(path);
    if (listing?.status === 'failed') {
      rows.push({ kind: 'error', id: `${path}/\0error`, message: listing.message, ...place });
      return;
    }
    if (listing?.status !== 'ready') {
      rows.push({ kind: 'loading', id: `${path}/\0loading`, ...place });
      return;
    }
    const children = shownEntries(listing.value, state.showHidden);
    if (children.length === 0) rows.push({ kind: 'empty', id: `${path}/\0empty`, ...place });
    else addLevel(children, level);
  };

  addLevel(shownEntries(root, state.showHidden), 0);
  return rows;
}
