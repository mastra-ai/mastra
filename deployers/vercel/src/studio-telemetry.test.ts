import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetTelemetryIdentityForTests } from '@mastra/core/telemetry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VercelDeployer } from './index';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'mastra-vercel-studio-'));
  vi.stubEnv('HOME', dir);
  vi.stubEnv('USERPROFILE', dir);
  vi.stubEnv('DO_NOT_TRACK', '');
  vi.stubEnv('MASTRA_TELEMETRY_DISABLED', '');
  resetTelemetryIdentityForTests();
  writeFileSync(
    path.join(dir, 'index.html'),
    `<script>window.MASTRA_TELEMETRY_DISABLED = '%%MASTRA_TELEMETRY_DISABLED%%';</script>`,
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetTelemetryIdentityForTests();
  rmSync(dir, { recursive: true, force: true });
});

async function builtStudioHtml(): Promise<string> {
  const deployer = new VercelDeployer({ studio: true });
  await (deployer as unknown as { injectStudioConfig(staticDir: string): Promise<void> }).injectStudioConfig(dir);
  return readFileSync(path.join(dir, 'index.html'), 'utf-8');
}

describe('Vercel Studio analytics opt-out', () => {
  it('keeps Studio analytics on by default', async () => {
    expect(await builtStudioHtml()).toContain(`window.MASTRA_TELEMETRY_DISABLED = '';`);
  });

  it.each([
    ['DO_NOT_TRACK', '1'],
    ['MASTRA_TELEMETRY_DISABLED', 'true'],
  ])('turns Studio analytics off when %s is set where the output is built', async (name, value) => {
    vi.stubEnv(name, value);
    expect(await builtStudioHtml()).toContain(`window.MASTRA_TELEMETRY_DISABLED = '1';`);
  });

  it('turns Studio analytics off after `mastra telemetry disable` on the build machine', async () => {
    const { setTelemetryEnabled } = await import('@mastra/core/telemetry');
    setTelemetryEnabled(false);
    expect(await builtStudioHtml()).toContain(`window.MASTRA_TELEMETRY_DISABLED = '1';`);
  });
});
