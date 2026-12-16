import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';

const ENTRY = fileURLToPath(new URL('../../index.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));

let cwd: string | undefined;
afterEach(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true });
});

describe('mastra factory dev', () => {
  // The command's module imports the CLI entry, which is still awaiting its own command parse.
  it('reaches the dev server instead of exiting on an unsettled top-level await', async () => {
    cwd = await mkdtemp(join(tmpdir(), 'mastra-factory-dev-'));
    const result = await execa(TSX, [ENTRY, 'factory', 'dev', '--dir', join(cwd, 'src/mastra')], {
      cwd,
      env: { CI: '1', MASTRA_TELEMETRY_DISABLED: '1' },
      reject: false,
      timeout: 60_000,
    });

    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).not.toContain('unsettled top-level await');
    expect(result.exitCode, output).not.toBe(13);
    expect(output).toContain('No index.ts and no file-based primitives found');
  }, 90_000);
});
