import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Identifies the code of the module at `url`: the file it was loaded from and when that file was
 * written. OpenCode's Node loader evaluates a local plugin once per location and adds a
 * `__opencode_reload` query to each load (packages/plugin/src/source.node.ts), so the query is
 * dropped. A plugin update installs into a new directory and a rebuild rewrites the file, so two
 * different builds never share an id, while every location of one build does.
 */
export function buildId(url: string): string {
  const file = new URL(url);
  file.search = '';
  file.hash = '';
  try {
    return `${file.href}@${statSync(fileURLToPath(file)).mtimeMs}`;
  } catch {
    // Not a readable file (a bundled or virtual module): the URL alone still tells installs apart.
    return file.href;
  }
}
