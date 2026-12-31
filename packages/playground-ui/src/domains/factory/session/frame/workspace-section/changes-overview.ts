import type { WorkspaceChange } from '@mastra/client-js';
import type { ReactNode } from 'react';

import { pluralize } from '@/lib/string';

/** The changes card draws a tile per file up to this many, then counts the rest. */
export const CHANGE_TILES_LIMIT = 4;

/** Conflicts lead: they are what blocks the branch. */
export function overviewOrder(changes: readonly WorkspaceChange[]): WorkspaceChange[] {
  return [
    ...changes.filter(change => change.status === 'conflicted'),
    ...changes.filter(change => change.status !== 'conflicted'),
  ];
}

export function conflictCount(changes: readonly WorkspaceChange[]): number {
  return changes.filter(change => change.status === 'conflicted').length;
}

export function splitPath(path: string): { name: string; directory: string } {
  const slash = path.lastIndexOf('/');
  return slash === -1
    ? { name: path, directory: '' }
    : { name: path.slice(slash + 1), directory: path.slice(0, slash) };
}

/** The part of a file's changed lines that were added, from 0 to 1; undefined when its lines aren't known. */
export function additionShare({ additions = 0, deletions = 0 }: WorkspaceChange): number | undefined {
  const lines = additions + deletions;
  return lines === 0 ? undefined : additions / lines;
}

interface WorkspaceRepositoryCounts {
  total: number;
  changed: number;
  unreadable: number;
}

interface WorkspaceChangeStats {
  files: readonly WorkspaceChange[];
  additions?: number;
  deletions?: number;
  repositories?: WorkspaceRepositoryCounts;
}

/** Changes that open a workspace, even one whose files are all it can show. */
export type OpenableChanges =
  | { state: 'unread' }
  | { state: 'loading' }
  | { state: 'files-only' }
  | { state: 'read'; stats: WorkspaceChangeStats };

/** `unreachable`: neither changes nor files can be read, so the card says why instead of opening. */
export type WorkspaceChangesSummary = OpenableChanges | { state: 'unreachable'; notice: ReactNode };

function filesLabel({ files, repositories }: WorkspaceChangeStats): string {
  const label = pluralize(files.length, 'file');
  if (!repositories || files.length === 0) return label;
  return `${label} in ${repositories.changed} of ${repositories.total} repos`;
}

function unreadableLabel({ repositories }: WorkspaceChangeStats): string | undefined {
  return repositories?.unreadable ? `${pluralize(repositories.unreadable, 'repo')} unreadable` : undefined;
}

function conflictsLabel({ files }: WorkspaceChangeStats): string | undefined {
  const conflicts = conflictCount(files);
  return conflicts > 0 ? pluralize(conflicts, 'conflict') : undefined;
}

export function changesName(changes: OpenableChanges): string {
  if (changes.state === 'loading') return 'Changes, loading';
  if (changes.state === 'files-only') return 'Show files';
  if (changes.state === 'unread') return 'Show changes';
  return ['Changes', filesLabel(changes.stats), conflictsLabel(changes.stats), unreadableLabel(changes.stats)]
    .filter(Boolean)
    .join(', ');
}
