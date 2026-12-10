import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crashLoop } from '../test-fixtures/crash-loop-workflow';
import { killProcess, makeStorageDir, PACKAGE_DIR, REDIS_URL, spawnFixture } from '../test-fixtures/harness';

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/crash-loop-workflow.entry.ts');

// A workflow step that kills its worker every time must not be run again by every
// worker that starts afterwards. Each crash counts as a delivery attempt, so the
// step runs three times and then the run fails. (COR-1611)
describe('evented workflow step that crashes its worker', () => {
  let storage: Awaited<ReturnType<typeof makeStorageDir>>;

  beforeAll(async () => {
    storage = await makeStorageDir('mastra-crash-loop-workflow-');
  });

  afterAll(async () => {
    await storage?.cleanup();
  });

  it('fails the run once its delivery attempts are used', async () => {
    const attemptsFile = join(storage.dir, 'attempts.log');
    const attempts = () =>
      existsSync(attemptsFile) ? readFileSync(attemptsFile, 'utf8').trim().split('\n').length : 0;
    const keyPrefix = `crash-loop-workflow-${randomUUID()}`;
    const runId = randomUUID();

    // Start servers one after another, as a supervisor restarting a crashed process would.
    for (let i = 0; i < 5; i++) {
      const server = spawnFixture({
        entry: ENTRY,
        label: `server-${i}`,
        env: {
          REDIS_URL,
          KEY_PREFIX: keyPrefix,
          STORAGE_URL: storage.storageUrl,
          ATTEMPTS_FILE: attemptsFile,
          RUN_ID: runId,
          START: i === 0 ? '1' : '',
        },
      });
      const exited = new Promise(r => server.proc.once('exit', r));
      // Give each server time to reclaim the step after the previous one died.
      await Promise.race([exited, new Promise(r => setTimeout(r, 6_000))]);
      await killProcess(server);
    }

    const mastra = new Mastra({
      logger: false,
      workflows: { crashLoop },
      storage: new LibSQLStore({ id: 'crash-loop-workflow-check', url: storage.storageUrl }),
    });
    const run = await mastra.getWorkflow('crashLoop').getWorkflowRunById(runId);

    expect(attempts()).toBe(3);
    expect(run?.status).toBe('failed');
  }, 90_000);
});
