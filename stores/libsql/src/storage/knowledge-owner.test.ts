import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';

import { afterAll, beforeAll, expect, it } from 'vitest';

let child: ChildProcess;

beforeAll(async () => {
  child = fork(new URL('./knowledge-owner.fixture.ts', import.meta.url), {
    execArgv: ['--import', 'tsx'],
    env: process.geteuid?.() === 0 ? { ...process.env, TMPDIR: '/tmp' } : process.env,
  });
  const [status] = await Promise.race([once(child, 'message'), once(child, 'exit')]);
  expect(status).toBe('ready');
});

afterAll(() => {
  if (child?.exitCode === null) child.kill();
});

it('requires isolated storage, holds ownership until close and refuses an unknown floor on restart', async () => {
  const verified = once(child, 'message');
  const exit = once(child, 'exit');
  child.send('run');
  const [status] = await Promise.race([verified, exit]);
  expect(status).toBe('verified');
  expect(await exit).toEqual([0, null]);
});
