import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
const tsx = fileURLToPath(import.meta.resolve('tsx'));
const name = 'mastra-knowledge';
const url = 'https://platform.mastra.ai/v1/mcp?toolsets=knowledge';
const add = ['add', '--transport', 'http', name, url];

describe('mastracode mcp', () => {
  let temp: string;
  let home: string;
  let cwd: string;
  let config: string;

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), 'mastracode-mcp-'));
    home = join(temp, 'home');
    cwd = join(temp, 'project');
    config = join(home, '.mastracode', 'mcp.json');
    mkdirSync(home);
    mkdirSync(cwd);
  });

  afterEach(() => rmSync(temp, { recursive: true, force: true }));

  function nodeOptions() {
    return {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        CODEX_HOME: join(home, '.codex'),
      },
      encoding: 'utf8' as const,
      timeout: 15_000,
    };
  }

  function node(...args: string[]) {
    const result = spawnSync(process.execPath, args, { ...nodeOptions(), stdio: 'pipe' });
    if (result.error) throw result.error;
    return result;
  }

  function cli(...args: string[]) {
    return node('--import', tsx, entry, 'mcp', ...args);
  }

  it('adds the Knowledge example without a TTY and the runtime reads the exact URL', () => {
    const result = cli(...add);
    expect(existsSync(config), `${result.stdout}\n${result.stderr}`).toBe(true);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(name);
    expect(result.stdout).toContain(config);
    expect(result.stdout).not.toContain(url);
    expect(existsSync(join(cwd, '.mastracode', 'mcp.json'))).toBe(false);

    const loader = node(
      '--import',
      tsx,
      '--input-type=module',
      '-e',
      `
      import { loadMcpConfig } from ${JSON.stringify(new URL('../../sdk/src/mcp/config.ts', import.meta.url).href)};
      console.log(JSON.stringify(loadMcpConfig(process.cwd()).mcpServers));
    `,
    );
    expect(loader.status, loader.stderr).toBe(0);
    expect(JSON.parse(loader.stdout)).toEqual({ [name]: { url } });
  }, 20_000);

  it('preserves existing raw config and leaves other scopes alone', () => {
    const existing = {
      custom: { enabled: true },
      mcpServers: {
        sibling: { url: 'https://example.com/${MCP_PATH}', headers: { Token: '${API_TOKEN}' }, custom: 42 },
      },
    };
    mkdirSync(dirname(config));
    writeFileSync(config, JSON.stringify(existing));
    const otherPaths = [join(cwd, '.mcp.json'), join(cwd, '.mastracode', 'mcp.json'), join(home, '.claude.json')];
    const other = '{"mcpServers":{"mastra-knowledge":{"url":"https://example.com/other"}}}\n';
    for (const path of otherPaths) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, other);
    }

    const result = cli(...add);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({
      ...existing,
      mcpServers: { ...existing.mcpServers, [name]: { url } },
    });
    for (const path of otherPaths) expect(readFileSync(path, 'utf8')).toBe(other);
  }, 20_000);

  it('keeps every registration when multiple add commands run concurrently', async () => {
    const existing = {
      // A populated config makes the overlapping read/write window observable across processes.
      mcpServers: { sibling: { command: 'echo', env: { LARGE_VALUE: 'x'.repeat(2_000_000) } } },
    };
    mkdirSync(dirname(config));
    writeFileSync(config, JSON.stringify(existing));
    const names = Array.from({ length: 8 }, (_, index) => `server-${index}`);
    const run = promisify(execFile);
    const results = await Promise.allSettled(
      names.map(server =>
        run(
          process.execPath,
          ['--import', tsx, entry, 'mcp', 'add', '--transport', 'http', server, url],
          nodeOptions(),
        ),
      ),
    );
    expect(results.filter(result => result.status === 'rejected')).toEqual([]);
    const { mcpServers } = JSON.parse(readFileSync(config, 'utf8'));
    expect(Object.keys(mcpServers).sort()).toEqual([...names, 'sibling'].sort());
    for (const server of names) expect(mcpServers[server]).toEqual({ url });
    expect(mcpServers.sibling).toEqual(existing.mcpServers.sibling);
  }, 20_000);

  it('keeps out a second writer and recovers when the first writer is killed', async () => {
    mkdirSync(dirname(config));
    writeFileSync(config, '{}');
    // Stop the real CLI at the config read, after it has acquired the lock.
    const preload = join(temp, 'pause-writer.cjs');
    writeFileSync(
      preload,
      `const fs = require('node:fs');
      const read = fs.readFileSync;
      fs.readFileSync = function (path, ...args) {
        if (path === ${JSON.stringify(realpathSync(config))}) {
          fs.writeSync(1, 'holding lock');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return read.call(this, path, ...args);
      };
      require('node:module').syncBuiltinESMExports();`,
    );
    const writer = spawn(process.execPath, ['--require', preload, '--import', tsx, entry, 'mcp', ...add], {
      ...nodeOptions(),
      stdio: ['ignore', 'pipe', 'ignore'],
      killSignal: 'SIGKILL',
    });
    const exited = once(writer, 'exit');
    try {
      const ready = once(writer.stdout, 'data').then(([chunk]) => String(chunk));
      expect(await Promise.race([ready, exited.then(() => 'writer exited')])).toBe('holding lock');
      const blocked = cli(...add);
      expect(blocked.status, blocked.stderr).toBe(1);
      expect(blocked.stderr).toContain('Timed out waiting');
      expect(readFileSync(config, 'utf8')).toBe('{}');
    } finally {
      writer.kill('SIGKILL');
      await exited;
    }
    const next = cli(...add);
    expect(next.status, next.stderr).toBe(0);
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ mcpServers: { [name]: { url } } });
  }, 20_000);

  it.skipIf(process.platform === 'win32')(
    'updates the target of a linked global config without replacing the link',
    () => {
      const target = join(home, 'managed-mcp.json');
      const existing = { mcpServers: { sibling: { url: 'https://example.com/mcp' } } };
      writeFileSync(target, JSON.stringify(existing));
      mkdirSync(dirname(config));
      symlinkSync('../managed-mcp.json', config);

      const result = cli(...add);
      expect(result.status, result.stderr).toBe(0);
      expect(lstatSync(config).isSymbolicLink()).toBe(true);
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({
        mcpServers: { ...existing.mcpServers, [name]: { url } },
      });
    },
    20_000,
  );

  it.skipIf(process.platform === 'win32')(
    'leaves a dangling global config link untouched',
    () => {
      const target = join(home, 'missing-mcp.json');
      mkdirSync(dirname(config));
      symlinkSync('../missing-mcp.json', config);

      const result = cli(...add);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Cannot read ${config}`);
      expect(lstatSync(config).isSymbolicLink()).toBe(true);
      expect(existsSync(target)).toBe(false);
    },
    20_000,
  );

  it.each([[], ['--help'], ['add', '-h']])(
    'shows help without writing config (%j)',
    (...args) => {
      const result = cli(...args);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('mastracode mcp add --transport http');
      expect(result.stdout).toContain('~/.mastracode/mcp.json');
      expect(existsSync(dirname(config))).toBe(false);
    },
    20_000,
  );

  it.each([
    { args: ['list'], message: /subcommand/i },
    { args: ['add', name, url], message: /--transport http/ },
    { args: ['add', '--transport', 'stdio', name, url], message: /--transport http/ },
    { args: add.slice(0, -1), message: /name and URL/ },
    { args: [...add, 'extra'], message: /name and URL/ },
    { args: [...add, '--scope', 'project'], message: /invalid options/i },
    { args: [...add.slice(0, -1), 'not-a-url'], message: /HTTP or HTTPS URL/ },
    { args: [...add.slice(0, -1), 'ftp://example.com'], message: /HTTP or HTTPS URL/ },
    { args: [...add.slice(0, -2), '__proto__', url], message: /server name/i },
  ])(
    'rejects $args before creating config',
    ({ args, message }) => {
      const result = cli(...args);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(message);
      expect(existsSync(dirname(config))).toBe(false);
    },
    20_000,
  );

  it.each([
    { content: '{"mcpServers":{"mastra-knowledge":{"url":"https://example.com"}}}\n', message: /already exists/ },
    { content: '{broken-private-value', message: /valid JSON/ },
    { content: '[]', message: /JSON object/ },
    { content: '{"mcpServers":null}', message: /mcpServers must be an object/ },
  ])(
    'does not replace an existing config when add fails ($message)',
    ({ content, message }) => {
      mkdirSync(dirname(config));
      writeFileSync(config, content);
      const result = cli(...add);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(message);
      expect(result.stderr).not.toContain('broken-private-value');
      expect(readFileSync(config, 'utf8')).toBe(content);
    },
    20_000,
  );
});
