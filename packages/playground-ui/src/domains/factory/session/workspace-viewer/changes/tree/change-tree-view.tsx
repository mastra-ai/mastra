import type { WorkspaceChanges } from '@mastra/client-js';
import { memo } from 'react';

import { buildChangeTree, groupedRepositories, repositoryProvider } from './change-tree';
import type { RepositoryProviders } from './change-tree';
import { ChangeTreeItem } from './change-tree-item';
import type { ChangeTreeFolderState } from './change-tree-item';
import { RepositoryChangesGroup } from './repository-changes-group';
import { Tree } from '@/ds/components/Tree';

interface ChangeTreeProps extends ChangeTreeFolderState {
  changes: WorkspaceChanges;
  repositoryProviders?: RepositoryProviders;
  selectedPath?: string;
  onSelect: (path: string) => void;
}

/** Memoized: the viewer around it renders again with every piece of the transcript that streams in. */
export const ChangeTree = memo(function ChangeTree({
  changes,
  repositoryProviders,
  openFolders,
  onFolderOpenChange,
  selectedPath,
  onSelect,
}: ChangeTreeProps) {
  const repositories = groupedRepositories(changes);

  if (!repositories) {
    return (
      <div className="p-2">
        <Tree selectedId={selectedPath} onSelect={onSelect}>
          {buildChangeTree(changes.changes).map(node => (
            <ChangeTreeItem
              key={node.path}
              node={node}
              openFolders={openFolders}
              onFolderOpenChange={onFolderOpenChange}
            />
          ))}
        </Tree>
      </div>
    );
  }

  return (
    <div className="flex flex-col p-2">
      {repositories.map(repository => (
        <RepositoryChangesGroup
          key={repository.prefix}
          repository={repository}
          provider={repositoryProvider(repositoryProviders, repository.slug)}
          openFolders={openFolders}
          onFolderOpenChange={onFolderOpenChange}
          selectedPath={selectedPath}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
});
