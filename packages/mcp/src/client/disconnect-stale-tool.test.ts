import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPClient } from './configuration.js';

const fixture = fileURLToPath(new URL('../__fixtures__/disconnect-pid-server.ts', import.meta.url));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

describe('MCPClient tools held after disconnect (#33454)', () => {
  let dir: string;
  let pidFile: string;
  let client: MCPClient<{ stdio: { command: string; args: string[] } }>;

  const pids = async () => (await readFile(pidFile, 'utf8')).trim().split('\n').map(Number);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mcp-disconnect-'));
    pidFile = join(dir, 'pids');
    client = new MCPClient({
      registerProcessHooks: false,
      servers: { stdio: { command: process.execPath, args: ['--import', 'tsx', fixture, pidFile] } },
    });
  });

  afterEach(async () => {
    try {
      await client.disconnect();
    } finally {
      const recorded = await pids().catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const pid of recorded) {
        if (isAlive(pid)) process.kill(pid, 'SIGKILL');
      }
      await vi.waitFor(() => expect(recorded.filter(isAlive)).toEqual([]), { timeout: 3_000 });
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not spawn a child for a held tool and still permits explicit rediscovery', async () => {
    const held = (await client.listTools()).stdio_pid;
    // Negotiation can spawn a probe before opening the actual stdio connection.
    const firstSpawns = await pids();
    const firstPid = firstSpawns.at(-1)!;
    await expect(held.execute!({})).resolves.toMatchObject({
      content: [{ type: 'text', text: String(firstPid) }],
    });
    expect(isAlive(firstPid)).toBe(true);

    await client.disconnect();
    await vi.waitFor(() => expect(isAlive(firstPid)).toBe(false), { timeout: 3_000 });
    await expect.soft(held.execute!({})).rejects.toThrow('MCP client is disconnected');
    expect.soft(await pids()).toEqual(firstSpawns);

    const fresh = (await client.listTools()).stdio_pid;
    const recorded = await pids();
    const secondPid = recorded.at(-1)!;
    expect(secondPid).not.toBe(firstPid);
    await expect(fresh.execute!({})).resolves.toMatchObject({
      content: [{ type: 'text', text: String(secondPid) }],
    });
    expect(isAlive(secondPid)).toBe(true);
    await expect.soft(held.execute!({})).rejects.toThrow('MCP client is disconnected');
    expect.soft(await pids()).toEqual(recorded);

    await client.disconnect();
    await vi.waitFor(() => expect(recorded.filter(isAlive)).toEqual([]), { timeout: 3_000 });
  }, 20_000);
});
