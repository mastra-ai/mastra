import { readFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { getProjectHooksPath, VALID_EVENTS } from '@mastra/code-sdk/hooks/config';
import {
  getClaudeSettingsPath,
  getGlobalMcpPath,
  getProjectMcpPath,
  getRootMcpPath,
  validateConfig,
} from '@mastra/code-sdk/mcp/config';
import { getPluginRegistryPath } from '@mastra/code-sdk/plugins/paths';
import type { PluginPathOptions } from '@mastra/code-sdk/plugins/paths';
import { loadPluginRegistry, mergePluginRegistries } from '@mastra/code-sdk/plugins/registry';

export type TrustGroup = { source: string; file: string; items: { name: string; detail: string }[] };

function readConfig(file: string) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

export function workspacePreview(options: PluginPathOptions, sources: readonly string[]): TrustGroup[] {
  const { projectRoot, configDir } = options;
  const groups: TrustGroup[] = [];
  function add(source: string, path: string, items: TrustGroup['items']) {
    if (items.length) groups.push({ source, file: relative(projectRoot, path), items });
  }

  if (sources.includes('MCP servers')) {
    // Walk highest priority first. A user server can shadow a Claude project entry.
    const global = getGlobalMcpPath(configDir);
    const seen = new Set<string>();
    for (const file of [
      getProjectMcpPath(projectRoot, configDir),
      getRootMcpPath(projectRoot),
      global,
      getClaudeSettingsPath(projectRoot),
    ]) {
      const raw = readConfig(file);
      const items: TrustGroup['items'] = [];
      for (const [name, server] of Object.entries(validateConfig(raw).mcpServers ?? {})) {
        if (seen.has(name)) continue;
        seen.add(name);
        if (file === global) continue;
        // Keep variable references literal. Never render expanded headers, environment or URL credentials.
        const detail =
          'command' in server
            ? [server.command, ...(server.args ?? []).filter(arg => typeof arg === 'string')].join(' ')
            : raw.mcpServers[name].url.replace(/^(https?:\/\/)[^/]*@/i, '$1').split(/[?#]/)[0];
        items.push({ name, detail });
      }
      add('MCP servers', file, items);
    }
  }
  if (sources.includes('hooks')) {
    const file = getProjectHooksPath(projectRoot, configDir);
    const hooks = readConfig(file);
    const items: TrustGroup['items'] = [];
    for (const name of VALID_EVENTS) {
      if (!Array.isArray(hooks?.[name])) continue;
      for (const hook of hooks[name]) {
        if (hook?.type === 'command' && typeof hook.command === 'string') items.push({ name, detail: hook.command });
      }
    }
    add('Hooks', file, items);
  }
  if (sources.includes('plugins')) {
    const file = getPluginRegistryPath('project', options);
    const plugins = mergePluginRegistries(
      loadPluginRegistry(getPluginRegistryPath('global', options)),
      loadPluginRegistry(file),
    );
    add(
      'Plugins',
      file,
      plugins
        .filter(p => p.scope === 'project' && p.enabled && !p.blocked)
        .map(p => ({ name: p.id, detail: isAbsolute(p.path) ? relative(projectRoot, p.path) || '.' : p.path })),
    );
  }
  return groups;
}
