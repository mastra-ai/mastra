import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  killProcess,
  makeStorageDir,
  PACKAGE_DIR,
  REDIS_URL,
  spawnFixture,
  waitForLine,
} from '../test-fixtures/harness';
import type { ManagedProcess } from '../test-fixtures/harness';

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/background-tool-two-workers.entry.ts');
const RUNS = 4;

type RunResult = {
  i: number;
  runId: string;
  live: { frames: string[]; ended: string };
  replay: { frames: string[]; ended: string };
  texts: string[];
  toolResults: unknown[];
  tasks: string[];
};

// An evented agent's background tool finishes after the run's model turn, so its completion notice
// starts one more turn that settles the thread. Every worker of a deploy must deliver that notice,
// not only the one that prepared the run, and observers must see the frames the caller saw. (COR-1647)
describe('background tool completion in an evented agent across workers', () => {
  const processes: ManagedProcess[] = [];
  const cleanups: (() => Promise<void>)[] = [];

  afterAll(async () => {
    await Promise.all(processes.map(p => killProcess(p)));
    await Promise.all(cleanups.map(c => c()));
  });

  async function runDeploy(roles: string[], toolMs: number): Promise<RunResult[]> {
    const storage = await makeStorageDir('mastra-bg-two-workers-');
    cleanups.push(storage.cleanup);
    const env = {
      REDIS_URL,
      KEY_PREFIX: `bg-two-workers-${randomUUID()}`,
      STORAGE_URL: storage.storageUrl,
      TOOL_MS: String(toolMs),
    };

    const workers = roles.map(role =>
      spawnFixture({ entry: ENTRY, label: role, env: { ...env, ROLE: 'worker', NODE_ID: role } }),
    );
    processes.push(...workers);
    await Promise.all(workers.map(w => waitForLine(w, 'ready')));

    const starterRole = roles.length ? 'api' : 'single';
    const starter = spawnFixture({
      entry: ENTRY,
      label: starterRole,
      env: { ...env, ROLE: starterRole, RUNS: String(RUNS) },
    });
    processes.push(starter);
    await waitForLine(starter, 'runs-done', RUNS * 45_000);

    for (const p of [...workers, starter]) expect(p.stdout).not.toContain('model-unmatched');
    return [...starter.stdout.matchAll(/^result:(.*)$/gm)].map(m => JSON.parse(m[1]!));
  }

  function expectSettled(results: RunResult[], toolMs: number) {
    expect(results).toHaveLength(RUNS);
    for (const { i, live, replay, texts, toolResults, tasks } of results) {
      expect({ i, ended: live.ended, tasks, toolResults, texts }).toEqual({
        i,
        ended: 'ended',
        tasks: ['completed'],
        toolResults: [{ waitedMs: toolMs }],
        texts: ['bg-two-workers done: research dispatched', 'bg-two-workers done: research finished'],
      });
      expect({ i, replay: replay.frames }).toEqual({ i, replay: live.frames });
    }
  }

  // 2 s finishes while the run is still waiting in its background check, so the run folds the result
  // in; 3 s finishes after the run ended, so the result is saved to the thread and wakes it.
  describe.each([
    { when: 'while the run waits for it', toolMs: 2000 },
    { when: 'after the run ended', toolMs: 3000 },
  ])('when the tool finishes $when', ({ toolMs }) => {
    it(
      'settles every run in a single process',
      async () => {
        expectSettled(await runDeploy([], toolMs), toolMs);
      },
      RUNS * 45_000 + 30_000,
    );

    it(
      'settles every run when the steps run on workers that did not start it',
      async () => {
        expectSettled(await runDeploy(['w1', 'w2'], toolMs), toolMs);
      },
      RUNS * 45_000 + 30_000,
    );
  });
});
