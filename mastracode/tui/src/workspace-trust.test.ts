import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { getAppDataDir } from '@mastra/code-sdk/utils/project';
import { expect, it } from 'vitest';
import { askWorkspaceTrust } from './workspace-trust.js';

const sources = ['hooks', 'MCP servers', 'plugins'];
function terminal(answer: string) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stderr = Object.assign(new PassThrough(), { isTTY: true });
  stdin.end(`${answer}\n`);
  return { stdin, stderr };
}

it.each([
  ['y', true],
  ['n', false],
  ['', false],
] as const)('remembers %s only for the selected workspace', async (answer, trusted) => {
  const root = mkdtempSync(join(getAppDataDir(), 'project-'));
  const { stdin, stderr } = terminal(answer);
  expect(await askWorkspaceTrust(root, sources, stdin, stderr)).toBe(trusted);
  expect(stderr.read().toString()).toContain('hooks, MCP servers, plugins');
  const second = terminal(trusted ? 'n' : 'y');
  expect(await askWorkspaceTrust(root, sources, second.stdin, second.stderr)).toBe(trusted);
  expect(second.stderr.readableLength).toBe(0);
  const other = mkdtempSync(join(getAppDataDir(), 'other-'));
  expect(await askWorkspaceTrust(other, sources, second.stdin, second.stderr)).toBe(!trusted);
});

it('never takes trust from a pipe', async () => {
  const root = mkdtempSync(join(getAppDataDir(), 'pipe-'));
  const { stdin, stderr } = terminal('y');
  stdin.isTTY = false;
  expect(await askWorkspaceTrust(root, sources, stdin, stderr)).toBe(false);
  expect(stderr.readableLength).toBe(0);
});
