import os from 'node:os';
import path from 'node:path';

/** Under OpenCode's own data root, on every platform (packages/util/src/global-roots.ts). */
function pluginDataPath(env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(data, 'opencode', 'plugins', 'mastra-om');
}

export function databasePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(pluginDataPath(env), 'memory.db');
}

// Not `pathToFileURL`: libsql cannot open its `/C:/...` form on Windows.
export function databaseUrl(file: string): string {
  return `file:${file.replaceAll('\\', '/').replace(/[%?#]/g, char => encodeURIComponent(char))}`;
}
