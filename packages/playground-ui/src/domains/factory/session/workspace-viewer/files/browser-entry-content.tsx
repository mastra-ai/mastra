import type { WorkspaceChange, WorkspaceTreeEntry } from '@mastra/client-js';

import { REPOSITORY_PROVIDER_ICONS } from '../../frame/workspace-section/repository-provider-icons';
import { LineCounts } from '../changes/change-counts';
import { FileMark } from './file-mark';
import type { RepositoryProvider } from '@/ds/components/RepositoryList';
import { Tree } from '@/ds/components/Tree';
import { Txt } from '@/ds/components/Txt';
import { IconFolder1 } from '@/ds/icons/central/IconFolder1';
import { IconFolderLink } from '@/ds/icons/central/IconFolderLink';
import { IconFolderOpen } from '@/ds/icons/central/IconFolderOpen';

/** `→ target` after a symlink's name. */
function LinkTarget({ target }: { target?: string }) {
  if (!target) return null;
  return (
    <Txt as="span" variant="caption" tone="muted" truncate className="ml-1.5">
      → {target}
    </Txt>
  );
}

export interface BrowserEntryContentProps {
  entry: WorkspaceTreeEntry;
  label: string;
  expanded?: boolean;
  /** Set when the entry is a repository's checkout. */
  provider?: RepositoryProvider;
  change?: WorkspaceChange;
  /** Some file in this folder changed. */
  holdsChanges: boolean;
  /** The agent is editing this file. */
  edited: boolean;
}

function EntryIcon({ entry, expanded, provider, change, edited }: BrowserEntryContentProps) {
  if (entry.type !== 'directory') {
    return (
      <Tree.Icon>
        <FileMark path={entry.name} status={change?.status} edited={edited} />
      </Tree.Icon>
    );
  }
  const FolderIcon = expanded ? IconFolderOpen : IconFolder1;
  const RowIcon =
    entry.linkedPath !== undefined ? IconFolderLink : provider ? REPOSITORY_PROVIDER_ICONS[provider] : FolderIcon;
  return (
    <Tree.Icon tone={provider || expanded ? 'ink' : 'muted'}>
      <RowIcon aria-hidden />
    </Tree.Icon>
  );
}

export function BrowserEntryContent(props: BrowserEntryContentProps) {
  const { entry, label, expanded, change, holdsChanges, edited } = props;
  const lit = expanded || change !== undefined || edited;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2 px-1.5">
      <EntryIcon {...props} />
      <Txt as="span" variant="caption" tone="ink" quiet={lit ? undefined : 'group'} truncate className="min-w-0">
        {label}
        <LinkTarget target={entry.symlinkTarget} />
      </Txt>
      <span className="ml-auto flex shrink-0 items-center">
        {change ? <LineCounts additions={change.additions} deletions={change.deletions} /> : null}
        {holdsChanges && !expanded ? (
          <span
            role="img"
            aria-label="Holds branch changes"
            title="Holds branch changes"
            className="size-1.5 rounded-full bg-badge-blue-indicator"
          />
        ) : null}
      </span>
    </span>
  );
}
