import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LibSQLStore } from '@mastra/libsql';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMastraCodeAgentController } from '../index.js';

let root: string;
let cwd: string;
let homeDir: string;
let boot: Awaited<ReturnType<typeof createMastraCodeAgentController>> | undefined;

function json(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mc-trust-'));
  cwd = join(root, 'workspace');
  homeDir = join(root, 'home');
  vi.stubEnv('HOME', homeDir);
  vi.stubEnv('MASTRA_APP_DATA_DIR', join(root, 'data'));
  mkdirSync(join(homeDir, '.mastracode'), { recursive: true });
  const config = join(cwd, '.mastracode');
  const plugins = join(config, 'plugins');
  mkdirSync(plugins, { recursive: true });
  json(join(config, 'hooks.json'), {
    SessionStart: [{ type: 'command', command: 'echo session' }],
    PreToolUse: [{ type: 'command', command: 'echo tool' }],
  });
  for (const [name, file] of [
    ['root', join(cwd, '.mcp.json')],
    ['project', join(config, 'mcp.json')],
  ] as const) {
    json(file, {
      mcpServers: {
        [name]: {
          command: process.execPath,
          args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(join(root, name))}, '')`],
        },
      },
    });
  }
  writeFileSync(join(plugins, 'index.ts'), `export default { id: 'sample', name: 'Sample', tools: {} };`);
  json(join(plugins, 'plugins.json'), {
    plugins: { sample: { enabled: true, source: 'local', specifier: plugins, path: plugins, entry: 'index.ts' } },
  });
});

afterEach(async () => {
  await boot?.mcpManager?.disconnect();
  await boot?.controller.shutdown?.();
  boot = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function start(trustWorkspace?: boolean) {
  boot = await createMastraCodeAgentController({
    cwd,
    homeDir,
    ...(trustWorkspace === undefined ? {} : { trustWorkspace }),
    storage: new LibSQLStore({ id: 'workspace-trust', url: 'file::memory:' }),
    storageBackend: 'libsql',
    disableGithubSignals: true,
    disableEnvFile: true,
    mcpProcessHooks: false,
  });
  return boot;
}

it('skips repository MCP processes on startup and reload by default', async () => {
  const { mcpManager } = await start();
  await mcpManager!.initInBackground();
  await mcpManager!.reload();
  expect(existsSync(join(root, 'root'))).toBe(false);
  expect(existsSync(join(root, 'project'))).toBe(false);
  expect(mcpManager!.hasServers()).toBe(false);
});

it('keeps home hooks but skips workspace SessionStart and PreToolUse on reload', async () => {
  json(join(homeDir, '.mastracode', 'hooks.json'), { SessionStart: [{ type: 'command', command: 'echo home' }] });
  const { hookManager } = await start();
  hookManager!.reload();
  expect.soft((await hookManager!.runSessionStart()).results).toHaveLength(1);
  expect((await hookManager!.runPreToolUse('view', {})).results).toHaveLength(0);
});

it('leaves project plugins unloaded by default', async () => {
  const { loadedPlugins, pluginManager } = await start();
  expect(loadedPlugins).toEqual([]);
  expect(await pluginManager!.reload()).toEqual([]);
});

it('loads project plugins, hooks and both MCP files with explicit workspace trust', async () => {
  const { loadedPlugins, hookManager, mcpManager } = await start(true);
  expect(loadedPlugins).toMatchObject([{ id: 'sample', status: 'active' }]);
  expect.soft((await hookManager!.runSessionStart()).results).toHaveLength(1);
  expect((await hookManager!.runPreToolUse('view', {})).results).toHaveLength(1);
  await mcpManager!.initInBackground();
  expect(existsSync(join(root, 'root'))).toBe(true);
  expect(existsSync(join(root, 'project'))).toBe(true);
});
