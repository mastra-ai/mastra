import type { WorkspaceChangesRepository } from '@mastra/client-js';

import { ChangeCounts } from '../change-counts';
import { buildChangeTree } from './change-tree';
import { ChangeTreeItem } from './change-tree-item';
import type { ChangeTreeFolderState } from './change-tree-item';
import { RepositoryGroupHeader } from './repository-group-header';
import type { RepositoryProvider } from '@/ds/components/RepositoryList';
import { Tree } from '@/ds/components/Tree';
import { Txt } from '@/ds/components/Txt';
import { pluralize } from '@/lib/string';

interface RepositoryChangesGroupProps extends ChangeTreeFolderState {
  repository: WorkspaceChangesRepository;
  provider?: RepositoryProvider;
  selectedPath?: string;
  onSelect: (path: string) => void;
}

function repositorySummary(repository: WorkspaceChangesRepository) {
  if (!repository.available) return 'Unavailable';
  return pluralize(repository.changes.length, 'file');
}

export function RepositoryChangesGroup({
  repository,
  provider,
  openFolders,
  onFolderOpenChange,
  selectedPath,
  onSelect,
}: RepositoryChangesGroupProps) {
  const tree = buildChangeTree(repository.changes, repository.prefix);
  const open = openFolders[repository.prefix] ?? true;

  return (
    <section aria-label={`Changes in ${repository.slug}`}>
      <RepositoryGroupHeader
        label={repository.slug}
        provider={provider}
        open={open}
        onOpenChange={next => onFolderOpenChange(repository.prefix, next)}
      >
        <Txt as="span" tone="muted" variant="meta" className="shrink-0">
          {repositorySummary(repository)}
        </Txt>
        {repository.changes.length ? (
          <ChangeCounts additions={repository.additions} deletions={repository.deletions} />
        ) : null}
      </RepositoryGroupHeader>
      {open && tree.length > 0 ? (
        <Tree selectedId={selectedPath} onSelect={onSelect} className="ml-2">
          {tree.map(node => (
            <ChangeTreeItem
              key={node.path}
              node={node}
              openFolders={openFolders}
              onFolderOpenChange={onFolderOpenChange}
            />
          ))}
        </Tree>
      ) : null}
    </section>
  );
}
