import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { expect, it } from 'vitest';

it('requires isolated storage, holds ownership until close and refuses an unknown floor on restart', async () => {
  const script = fileURLToPath(new URL('./knowledge-owner.fixture.ts', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', script], {
    env: process.geteuid?.() === 0 ? { ...process.env, TMPDIR: '/tmp' } : process.env,
  });
  expect(stdout).toContain('owner lifecycle verified');
});
