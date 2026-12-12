import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * File and mtime of the module at `url`, without the `__opencode_reload` query OpenCode adds per
 * location (packages/plugin/src/source.node.ts): one id per build, shared by all its locations.
 */
export function buildId(url: string): string {
  const file = new URL(url);
  file.search = '';
  file.hash = '';
  try {
    return `${file.href}@${statSync(fileURLToPath(file)).mtimeMs}`;
  } catch {
    return file.href;
  }
}
