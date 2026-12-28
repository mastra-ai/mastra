import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { getProjectHooksPath } from './hooks/config.js';
import { getClaudeSettingsPath, getProjectMcpPath, getRootMcpPath } from './mcp/config.js';
import { getPluginRegistryPath } from './plugins/paths.js';
import type { MastraCodeConfig } from './index.js';

export function workspaceSources(
  projectRoot: string,
  configDir: string,
  homeDir = homedir(),
  config?: MastraCodeConfig,
) {
  const isHome = resolve(homeDir) === resolve(projectRoot);
  const sources: string[] = [];
  if (!config?.disableHooks && !isHome && existsSync(getProjectHooksPath(projectRoot, configDir))) {
    sources.push('hooks');
  }
  if (
    !config?.disableMcp &&
    (existsSync(getRootMcpPath(projectRoot)) ||
      existsSync(getClaudeSettingsPath(projectRoot)) ||
      (!isHome && existsSync(getProjectMcpPath(projectRoot, configDir))))
  ) {
    sources.push('MCP servers');
  }
  if (!config?.disablePlugins && !isHome && existsSync(getPluginRegistryPath('project', { projectRoot, configDir }))) {
    sources.push('plugins');
  }
  return sources;
}

export async function resolveWorkspaceTrust(
  projectRoot: string,
  configDir: string,
  homeDir = homedir(),
  config?: MastraCodeConfig,
): Promise<boolean> {
  const choice = config?.trustWorkspace;
  if (choice === true) return true;
  const sources = workspaceSources(projectRoot, configDir, homeDir, config);
  if (!sources.length) return false;
  if (typeof choice === 'function') return (await choice(projectRoot, sources)) === true;
  process.stderr.write(
    `Skipped workspace ${sources.join(', ')}. Use --trust-workspace or set trustWorkspace: true in the SDK to enable them.\n`,
  );
  return false;
}
