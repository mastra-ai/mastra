import type { WorkspaceChange, WorkspaceChanges } from '@mastra/client-js';

import { unreadableRepositories } from '../changes/unreadable-repositories';
import { foldersAbove } from './folders-above';

export interface ChangeMarks {
  files: ReadonlyMap<string, WorkspaceChange>;
  folders: ReadonlySet<string>;
}

export const NO_CHANGE_MARKS: ChangeMarks = { files: new Map(), folders: new Set() };

export function changeMarks(changes: WorkspaceChanges): ChangeMarks {
  if (!changes.available) return NO_CHANGE_MARKS;
  const folders = new Set(changes.changes.flatMap(({ path }) => foldersAbove(path)));
  return { files: new Map(changes.changes.map(change => [change.path, change])), folders };
}

/** Why some files that changed may not be marked; undefined when every checkout was read. */
export function changeMarksNotice(changes: WorkspaceChanges): string | undefined {
  const unreadable = unreadableRepositories(changes);
  if (unreadable.length > 0) return `Change marks unavailable for ${unreadable.join(', ')}`;
  return changes.available ? undefined : 'Change marks unavailable';
}
