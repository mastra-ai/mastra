import os from 'node:os';
import path from 'node:path';

/**
 * The plugin's data directory under OpenCode's XDG data root. OpenCode gives server plugins no
 * data directory of their own, so this follows the root the host itself uses:
 * `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode`, on every platform including Windows
 * (packages/util/src/global-roots.ts). The environment is read per call so the contract harness can
 * point it at a throwaway home.
 */
export function pluginDataPath(env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(data, 'opencode', 'plugins', 'mastra-om');
}

/** The one database every location and session of the process shares. */
export function databasePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(pluginDataPath(env), 'memory.db');
}

/**
 * The libsql URL for a local database file. libsql reads the text after `file:` as a path and
 * percent-decodes it, while `pathToFileURL` would produce `/C:/...`, which libsql cannot open on
 * Windows. Forward slashes work on every platform.
 */
export function databaseUrl(file: string): string {
  return `file:${file.replaceAll('\\', '/').replace(/[%?#]/g, (char) => encodeURIComponent(char))}`;
}
