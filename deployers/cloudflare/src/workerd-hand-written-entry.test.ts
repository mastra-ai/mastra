import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unstable_dev } from 'wrangler';
import type { Unstable_DevWorker } from 'wrangler';

// The supported way to run Mastra on Workers without `CloudflareDeployer`: a hand-written entry that mounts
// `MastraServer` from `@mastra/hono`, bundled by Wrangler with no aliases.
// Workers with a compatibility date before 2026-11-17 have no `import.meta.url`. `@mastra/server`'s build
// called `createRequire(import.meta.url)` while its modules loaded, so such a Worker failed to start with
// "The argument 'path' must be a file URL object, a file URL string, or an absolute path string. Received
// 'undefined'". `CloudflareDeployer` hides this by aliasing `module`; a hand-written entry has no such alias.
const fixture = join(import.meta.dirname, '__tests__', 'fixtures', 'hand-written-entry-worker', 'index.ts');

describe('hand-written @mastra/hono entry in workerd', () => {
  const date = '2026-11-01';
  let projectDir: string;
  let dev: Unstable_DevWorker;

  beforeAll(async () => {
    projectDir = await mkdtemp(join(import.meta.dirname, '..', '.workerd-test-'));
    const config = join(projectDir, 'wrangler.jsonc');
    await writeFile(
      config,
      JSON.stringify({ name: 'hand-written-entry', compatibility_date: date, compatibility_flags: ['nodejs_compat'] }),
    );
    dev = await unstable_dev(fixture, {
      config,
      ip: '127.0.0.1',
      port: 0,
      logLevel: 'error',
      experimental: { disableExperimentalWarning: true, testMode: true },
    });
  }, 120_000);

  afterAll(async () => {
    await dev?.stop();
    await rm(projectDir, { recursive: true, force: true });
  });

  it('starts and lists the agents', async () => {
    const response = await dev.fetch('/api/agents');
    expect(response.status).toBe(200);
    expect(Object.keys((await response.json()) as object)).toEqual(['support']);
  });

  it('runs without import.meta.url, the condition this suite covers', async () => {
    const { type } = (await (await dev.fetch('/import-meta-url')).json()) as { type: string };
    expect(type).toBe('undefined');
  });
});
