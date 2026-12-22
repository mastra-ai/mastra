import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetTelemetryIdentityForTests } from '@mastra/core/telemetry';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerTelemetryCommand } from './telemetry';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'mastra-cli-telemetry-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('DO_NOT_TRACK', '');
  vi.stubEnv('MASTRA_TELEMETRY_DISABLED', '');
  resetTelemetryIdentityForTests();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetTelemetryIdentityForTests();
  await rm(home, { recursive: true, force: true });
});

async function mastra(args: string[], env: Record<string, string> = {}): Promise<string> {
  for (const [key, value] of Object.entries(env)) {
    vi.stubEnv(key, value);
  }
  const lines: string[] = [];
  const info = vi.spyOn(console, 'info').mockImplementation((...parts: unknown[]) => {
    lines.push(parts.join(' '));
  });
  const program = new Command().exitOverride();
  registerTelemetryCommand(program);
  try {
    await program.parseAsync(['telemetry', ...args], { from: 'user' });
  } finally {
    info.mockRestore();
    for (const key of Object.keys(env)) {
      vi.stubEnv(key, '');
    }
    resetTelemetryIdentityForTests();
  }
  return lines.join('\n');
}

async function savedFile(): Promise<unknown> {
  return JSON.parse(await readFile(join(home, '.mastra', 'analytics.json'), 'utf8'));
}

describe('mastra telemetry', () => {
  it('is enabled by default', async () => {
    const status = await mastra(['status']);
    expect(status).toContain('Telemetry is enabled (default).');
    expect(status).toContain('https://mastra.ai/docs/telemetry');
    await expect(readFile(join(home, '.mastra', 'analytics.json'))).rejects.toThrow();
  });

  it('saves disable and enable in the shared analytics file', async () => {
    await mastra(['disable']);
    expect(await savedFile()).toEqual({ telemetryEnabled: false });
    expect(await mastra(['status'])).toContain('Telemetry is disabled (saved with `mastra telemetry`).');

    await mastra(['enable']);
    expect(await savedFile()).toEqual({ telemetryEnabled: true });
    expect(await mastra(['status'])).toContain('Telemetry is enabled (saved with `mastra telemetry`).');
  });

  it('reports when an environment variable overrides the saved setting', async () => {
    expect(await mastra(['enable'], { DO_NOT_TRACK: '1' })).toContain(
      'It stays disabled: set by the DO_NOT_TRACK environment variable.',
    );

    await mastra(['disable']);
    expect(await mastra(['status'], { MASTRA_TELEMETRY_DISABLED: 'false' })).toContain(
      'Telemetry is enabled (set by the MASTRA_TELEMETRY_DISABLED environment variable).',
    );
  });
});
