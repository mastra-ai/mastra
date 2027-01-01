/** Resolves `.` and `..` in an absolute path. */
function normalize(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '..') segments.pop();
    else if (segment && segment !== '.') segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/**
 * Where a file the agent names sits in the workspace's tree; undefined for one outside it. `rootPath` is the tree's
 * top level in the sandbox; a server older than it leaves the agent's working directory, where Factory puts the same
 * place. A relative path starts from that directory, else from the top level.
 */
export function treePathOf(
  path: string,
  { rootPath, workingDirectory }: { rootPath: string | undefined; workingDirectory?: string },
): string | undefined {
  const top = rootPath ?? workingDirectory;
  if (top === undefined) return undefined;
  const root = normalize(top);
  const absolute = normalize(path.startsWith('/') ? path : `${workingDirectory ?? root}/${path}`);
  const above = root === '/' ? root : `${root}/`;
  return absolute.startsWith(above) && absolute.length > above.length ? absolute.slice(above.length) : undefined;
}
