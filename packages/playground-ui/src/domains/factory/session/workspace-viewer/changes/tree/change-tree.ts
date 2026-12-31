import type { WorkspaceChange, WorkspaceChanges } from '@mastra/client-js';

import type { RepositoryProvider } from '@/ds/components/RepositoryList';

export interface ChangeTreeNode {
  path: string;
  name: string;
  change?: WorkspaceChange;
  children: ChangeTreeNode[];
}

/** Each repository's host, by its slug in lower case. */
export type RepositoryProviders = Readonly<Record<string, RepositoryProvider | undefined>>;

function ensureChangeDirectory(nodes: ChangeTreeNode[], path: string, name: string): ChangeTreeNode {
  const existing = nodes.find(node => node.path === path);
  if (existing) return existing;

  const directory = { path, name, children: [] } satisfies ChangeTreeNode;
  nodes.push(directory);
  return directory;
}

function addChange(nodes: ChangeTreeNode[], change: WorkspaceChange, repositoryPrefix: string) {
  const segments = change.path.slice(repositoryPrefix.length).split('/').filter(Boolean);
  let siblings = nodes;
  let currentPath = repositoryPrefix;

  segments.forEach((segment, index) => {
    currentPath = currentPath && !currentPath.endsWith('/') ? `${currentPath}/${segment}` : `${currentPath}${segment}`;
    if (index === segments.length - 1) {
      siblings.push({ path: change.path, name: segment, change, children: [] });
      return;
    }

    const directory = ensureChangeDirectory(siblings, currentPath, segment);
    siblings = directory.children;
  });
}

function compactChangeTree(node: ChangeTreeNode): ChangeTreeNode {
  const children = sortChangeTree(node.children);
  const [only, ...others] = children;
  // The children are compacted already, so an only folder has no other only folder under it.
  if (node.change || !only || only.change || others.length > 0) return { ...node, children };
  return { ...only, name: `${node.name}/${only.name}` };
}

function sortChangeTree(nodes: ChangeTreeNode[]): ChangeTreeNode[] {
  return nodes.map(compactChangeTree).sort((a, b) => {
    if (Boolean(a.change) !== Boolean(b.change)) return a.change ? 1 : -1;
    return a.name.localeCompare(b.name);
  });
}

export function buildChangeTree(changes: WorkspaceChange[], repositoryPrefix = ''): ChangeTreeNode[] {
  const nodes: ChangeTreeNode[] = [];
  changes.forEach(change => addChange(nodes, change, repositoryPrefix));
  return sortChangeTree(nodes);
}

function treeChanges(nodes: ChangeTreeNode[]): WorkspaceChange[] {
  return nodes.flatMap(node => (node.change ? [node.change] : treeChanges(node.children)));
}

export function groupedRepositories(changes: WorkspaceChanges) {
  return changes.repositories && changes.repositories.length > 1 ? changes.repositories : undefined;
}

export function changesInTreeOrder(changes: WorkspaceChanges): WorkspaceChange[] {
  const repositories = groupedRepositories(changes);
  if (!repositories) return treeChanges(buildChangeTree(changes.changes));
  return repositories.flatMap(repository => treeChanges(buildChangeTree(repository.changes, repository.prefix)));
}

export function repositoryProvider(
  repositoryProviders: RepositoryProviders | undefined,
  slug: string,
): RepositoryProvider | undefined {
  if (!repositoryProviders) return undefined;
  return repositoryProviders[slug.toLowerCase()] ?? 'github';
}
