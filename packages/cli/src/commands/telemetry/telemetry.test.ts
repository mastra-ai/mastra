import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ENTRY = fileURLToPath(new URL('../../index.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'mastra-cli-telemetry-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function mastra(args: string[], env: Record<string, string> = {}) {
  return execa(TSX, [ENTRY, 'telemetry', ...args], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH ?? '', CI: '1', ...env },
    extendEnv: false,
    reject: false,
    timeout: 60_000,
  });
}

async function savedFile(): Promise<unknown> {
  return JSON.parse(await readFile(join(home, '.mastra', 'analytics.json'), 'utf8'));
}

describe('mastra telemetry', { timeout: 60_000 }, () => {
  it('is enabled by default', async () => {
    const status = await mastra(['status']);
    expect(status.exitCode, status.stderr).toBe(0);
    expect(status.stdout).toContain('Telemetry is enabled (default).');
    expect(status.stdout).toContain('https://mastra.ai/docs/telemetry');
    await expect(readFile(join(home, '.mastra', 'analytics.json'))).rejects.toThrow();
  });

  it('saves disable and enable in the shared analytics file', async () => {
    const disabled = await mastra(['disable']);
    expect(disabled.exitCode, disabled.stderr).toBe(0);
    expect(await savedFile()).toEqual({ telemetryEnabled: false });
    expect((await mastra(['status'])).stdout).toContain('Telemetry is disabled (saved with `mastra telemetry`).');

    const enabled = await mastra(['enable']);
    expect(enabled.exitCode, enabled.stderr).toBe(0);
    expect(await savedFile()).toEqual({ telemetryEnabled: true });
    expect((await mastra(['status'])).stdout).toContain('Telemetry is enabled (saved with `mastra telemetry`).');
  });

  it('reports when an environment variable overrides the saved setting', async () => {
    const enabled = await mastra(['enable'], { DO_NOT_TRACK: '1' });
    expect(enabled.stdout).toContain('It stays disabled: set by the DO_NOT_TRACK environment variable.');

    await mastra(['disable']);
    const status = await mastra(['status'], { MASTRA_TELEMETRY_DISABLED: 'false' });
    expect(status.stdout).toContain(
      'Telemetry is enabled (set by the MASTRA_TELEMETRY_DISABLED environment variable).',
    );
  });
});
