import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

it('removes live workspace servers, hooks and plugins together without restarting', async () => {
  const pidFile = join(root, 'server.pid');
  const server = join(root, 'server.mjs');
  writeFileSync(
    server,
    `
    import { writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    writeFileSync(process.argv[2], String(process.pid));
    createInterface({input:process.stdin}).on('line', line => {
      const {id, method, params} = JSON.parse(line);
      if (id === undefined) return;
      const result = method === 'initialize'
        ? {protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'sample',version:'1.0.0'}}
        : {tools:[{name:'ping',inputSchema:{type:'object',properties:{}}}]};
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    });
  `,
  );
  json(join(cwd, '.mcp.json'), { mcpServers: { sample: { command: process.execPath, args: [server, pidFile] } } });
  rmSync(join(cwd, '.mastracode/mcp.json'));
  const { workspaceTrust, mcpManager, hookManager, pluginManager } = await start(true);
  await mcpManager!.initInBackground();
  const pid = Number(readFileSync(pidFile, 'utf8'));
  expect(process.kill(pid, 0)).toBe(true);
  expect(mcpManager!.getTools()).toHaveProperty('sample_ping');
  expect((await hookManager!.runPreToolUse('view', {})).results).toHaveLength(1);
  expect(pluginManager!.getLoadedPlugins()).toHaveLength(1);
  await workspaceTrust.setTrusted(false);
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  expect(mcpManager!.getTools()).not.toHaveProperty('sample_ping');
  expect((await hookManager!.runPreToolUse('view', {})).results).toHaveLength(0);
  expect(pluginManager!.getLoadedPlugins()).toEqual([]);
  await mcpManager!.reload();
  expect(mcpManager!.hasServers()).toBe(false);
  await workspaceTrust.setTrusted(true);
  expect(mcpManager!.getTools()).toHaveProperty('sample_ping');
  expect((await hookManager!.runPreToolUse('view', {})).results).toHaveLength(1);
  expect(pluginManager!.getLoadedPlugins()).toHaveLength(1);
});
