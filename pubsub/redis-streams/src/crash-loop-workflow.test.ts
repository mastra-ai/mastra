import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crashLoop } from '../test-fixtures/crash-loop-workflow';
import type { ManagedProcess } from '../test-fixtures/harness';
import {
  killProcess,
  makeStorageDir,
  PACKAGE_DIR,
  REDIS_URL,
  spawnFixture,
  waitForLine,
} from '../test-fixtures/harness';

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/crash-loop-workflow.entry.ts');
// Per server: long enough for a cold start plus a reclaim (1s idle in the fixture).
const SERVER_DEADLINE_MS = 20_000;
// More servers than the step has attempts, so a step that never stops running fails the test.
const MAX_SERVERS = 6;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const stopAll = (servers: ManagedProcess[]) =>
  Promise.all(servers.filter(s => s.proc.exitCode === null && s.proc.signalCode === null).map(s => killProcess(s)));

// A workflow step that kills its worker every time must not be run again by every
// worker that starts afterwards. Each crash counts as a delivery attempt, so the
// step runs once per delivery the transport allows (5 by default) and then the run fails. (COR-1611)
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
    const mastra = new Mastra({
      logger: false,
      workflows: { crashLoop },
      storage: new LibSQLStore({ id: 'crash-loop-workflow-check', url: storage.storageUrl }),
    });
    const runStatus = async () => (await mastra.getWorkflow('crashLoop').getWorkflowRunById(runId))?.status;

    const servers: ManagedProcess[] = [];
    const startServer = () => {
      const server = spawnFixture({
        entry: ENTRY,
        label: `server-${servers.length}`,
        env: {
          REDIS_URL,
          KEY_PREFIX: keyPrefix,
          STORAGE_URL: storage.storageUrl,
          ATTEMPTS_FILE: attemptsFile,
          RUN_ID: runId,
          START: servers.length === 0 ? '1' : '',
        },
      });
      servers.push(server);
      return server;
    };
    const report = async (problem: string) => {
      const output = servers.map(s => `[${s.label}] stdout:\n${s.stdout}\n[${s.label}] stderr:\n${s.stderr}`);
      return new Error(`${problem} (step runs: ${attempts()}, run status: ${await runStatus()})\n${output.join('\n')}`);
    };

    try {
      // Start servers one after another, as a supervisor restarting a crashed process would.
      // Each one either takes the step over and dies in it, or fails the run.
      while ((await runStatus()) !== 'failed') {
        if (servers.length === MAX_SERVERS) throw await report(`run not failed after ${MAX_SERVERS} servers`);
        const server = startServer();
        let exit: NodeJS.Signals | number | null | undefined;
        server.proc.once('exit', (code, signal) => (exit = signal ?? code));
        const deadline = Date.now() + SERVER_DEADLINE_MS;
        while (exit === undefined && (await runStatus()) !== 'failed') {
          if (Date.now() > deadline) throw await report(`${server.label} neither crashed nor failed the run`);
          await sleep(250);
        }
        // The step SIGKILLs its process; under the tsx wrapper that shows as exit code 137 (128 + 9).
        if (exit !== undefined && exit !== 'SIGKILL' && exit !== 137) {
          throw await report(`${server.label} exited with ${exit}`);
        }
      }
      await stopAll(servers);

      // A server started after the failure finds nothing left to run.
      const after = startServer();
      await waitForLine(after, 'server-ready', SERVER_DEADLINE_MS);
      await sleep(3_000); // three reclaim idle windows
      expect(attempts()).toBe(5);
      expect(await runStatus()).toBe('failed');
    } finally {
      await stopAll(servers);
    }
  }, 180_000);
});
