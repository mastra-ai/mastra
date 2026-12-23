import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { visibleWidth } from '@earendil-works/pi-tui';
import { getAppDataDir } from '@mastra/code-sdk/utils/project';
import { expect, it, vi } from 'vitest';
import { workspacePreview } from './workspace-trust-preview.js';
import { askWorkspaceTrust, resetWorkspaceTrust, WorkspaceTrustPrompt } from './workspace-trust.js';

const sources = ['hooks', 'MCP servers', 'plugins'];
const up = '\x1b[A';
const enter = '\r';
function folder() {
  return mkdtempSync(join(getAppDataDir(), 'project-'));
}
function choose(root: string, ...keys: string[]) {
  return askWorkspaceTrust(root, sources, {
    prompt: (path, groups) =>
      new Promise(resolve => {
        const prompt = new WorkspaceTrustPrompt(path, groups, () => 25, resolve);
        for (const key of keys) prompt.handleInput(key);
      }),
  });
}

it.each([true, false])('remembers only explicit choices (%s) for the selected folder until reset', async trusted => {
  const root = folder();
  expect(await choose(root, ...(trusted ? [up, enter] : [enter]))).toBe(trusted);
  const prompt = vi.fn(async () => !trusted);
  expect(await askWorkspaceTrust(root, sources, { prompt })).toBe(trusted);
  expect(prompt).not.toHaveBeenCalled();
  expect(await askWorkspaceTrust(folder(), sources, { prompt })).toBe(!trusted);
  resetWorkspaceTrust(root);
  expect(await askWorkspaceTrust(root, sources, { prompt })).toBe(!trusted);
  expect(prompt).toHaveBeenCalledTimes(2);
});

it.each(['?', '\x1b', '\x03', 'y', ' '])(
  'dismisses %s without storing a decision, even after moving to Trust',
  async key => {
    const root = folder();
    expect(await choose(root, up, key, enter)).toBe(false);
    expect(await choose(root, up, enter)).toBe(true);
  },
);

it('does not save a closed dialog', async () => {
  const root = folder();
  expect(await askWorkspaceTrust(root, sources, { prompt: async () => undefined })).toBe(false);
  expect(await choose(root, up, enter)).toBe(true);
});

it('shows the effective entries by file, without terminal controls or expanded credentials', () => {
  const projectRoot = folder();
  mkdirSync(join(projectRoot, '.mastracode/plugins'), { recursive: true });
  mkdirSync(join(projectRoot, '.claude'));
  const write = (name: string, value: unknown) => writeFileSync(join(projectRoot, name), JSON.stringify(value));
  write('.mcp.json', {
    mcpServers: { docs: { url: 'https://example.com/mcp?key=private' }, tools: { command: 'shadowed' } },
  });
  write('.mastracode/mcp.json', {
    mcpServers: { tools: { command: 'node', args: ['server.js'], env: { KEY: 'private' } } },
  });
  write('.claude/settings.local.json', { mcpServers: { build: { command: 'npm', args: ['run', 'build'] } } });
  write('.mastracode/hooks.json', {
    SessionStart: [{ type: 'command', command: 'echo hello' }],
    PreToolUse: [{ type: 'command', command: 'node \x1b[2Jcheck.js ' + 'a'.repeat(200) }],
  });
  const record = {
    source: 'local',
    specifier: 'local',
    enabled: true,
    entry: 'index.ts',
    path: join(projectRoot, 'plugins/metrics'),
  };
  write('.mastracode/plugins/plugins.json', { plugins: { metrics: record, disabled: { ...record, enabled: false } } });
  const groups = workspacePreview({ projectRoot, homeDir: folder() }, sources);
  const view = new WorkspaceTrustPrompt(projectRoot, groups, () => 40, vi.fn());
  const screen = stripVTControlCharacters(view.render(88).join('\n'));
  for (const text of [
    '.mcp.json',
    'docs  →  https://example.com/mcp',
    '.mastracode/mcp.json',
    'tools  →  node server.js',
    '.claude/settings.local.json',
    'build  →  npm run build',
    '.mastracode/hooks.json',
    'SessionStart  →  echo hello',
    'PreToolUse  →  node check.js',
    '.mastracode/plugins/plugins.json',
    'metrics  →  plugins/metrics',
    'Trust this folder',
    "Don't trust (skip these)",
    '/trust',
    '…',
  ])
    expect(screen).toContain(text);
  expect(screen).not.toMatch(/private|disabled|shadowed/);
  expect(screen).not.toContain(projectRoot);
  expect(view.render(40).every(line => visibleWidth(line) <= 40)).toBe(true);
});

it('keeps choices visible while paging through long previews', () => {
  const items = Array.from({ length: 32 }, (_, i) => ({ name: `server-${i}`, detail: 'node server.js' }));
  const prompt = new WorkspaceTrustPrompt(
    folder(),
    [{ source: 'MCP servers', file: '.mcp.json', items }],
    () => 20,
    vi.fn(),
  );
  expect(prompt.render(80).join('\n')).not.toContain('server-31');
  for (let i = 0; i < 10; i++) prompt.handleInput('\x1b[6~');
  const last = prompt.render(80);
  expect(last.length).toBeLessThanOrEqual(20);
  expect(last.join('\n')).toContain('server-31');
  expect(last.join('\n')).toContain("Don't trust");
});
