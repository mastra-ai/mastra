/**
 * A suspension must not reach readers before the run is resumable (COR-1627).
 *
 * Two processes share Postgres and Redis. The owner starts a run that parks on a tool approval while the
 * write recording the run as suspended is slowed down; the answerer approves the run from its own process
 * the moment the owner's `closeOnSuspend` reader sees the approval prompt. The prompt must only appear once
 * the suspended run is saved, so the approval resumes it. The resumed run parks on a second approval, which
 * must likewise only appear once saved, and answering that one finishes the run. The answerer also follows the
 * run's thread, and the approval it shows there must be saved too.
 *
 * Requires Postgres at POSTGRES_CONNECTION_STRING and Redis at REDIS_URL (`docker compose up`).
 */
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { PostgresStore } from '@mastra/pg';
import { afterEach, describe, expect, it } from 'vitest';
import {
  killProcess,
  makeStorageDir,
  PACKAGE_DIR,
  REDIS_URL,
  spawnFixture,
  waitForLine,
} from '../test-fixtures/harness';
import type { ManagedProcess } from '../test-fixtures/harness';

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/suspend-after-persist.entry.ts');
const POSTGRES = process.env.POSTGRES_CONNECTION_STRING ?? 'postgres://postgres:postgres@localhost:5436/postgres';

const cases = [
  { engine: 'plain', storageVersion: 1 },
  { engine: 'plain', storageVersion: 2 },
  { engine: 'evented', storageVersion: 1 },
  { engine: 'evented', storageVersion: 2 },
] as const;

describe.each(cases)('approval answered from another process: $engine agent, storage v$storageVersion', c => {
  const processes: ManagedProcess[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const proc of processes.splice(0)) await killProcess(proc);
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  it('shows the approval prompt only once the run can be resumed', async () => {
    const dir = await makeStorageDir('mastra-suspend-after-persist-');
    const schema = `sap_${randomUUID().slice(0, 8)}`;
    cleanups.push(dir.cleanup, async () => {
      const store = new PostgresStore({ id: `${schema}_cleanup`, schemaName: schema, connectionString: POSTGRES });
      await store.db.none(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await store.close();
    });
    const env = {
      ENGINE: c.engine,
      STORAGE_VERSION: String(c.storageVersion),
      POSTGRES,
      SCHEMA: schema,
      REDIS_URL,
      KEY_PREFIX: schema,
      PARKED_FILE: join(dir.dir, 'parked.json'),
      DELAY_MS: '2000',
    };

    const answerer = spawnFixture({ entry: ENTRY, label: 'answerer', env: { ...env, ROLE: 'answerer' } });
    processes.push(answerer);
    await waitForLine(answerer, 'ready', 60_000);
    const owner = spawnFixture({ entry: ENTRY, label: 'owner', env: { ...env, ROLE: 'owner' } });
    processes.push(owner);

    await waitForLine(owner, 'parked:', 60_000);
    const parked = JSON.parse(owner.stdout.match(/parked:(.*)/)![1]!);
    await waitForLine(answerer, 'answered:', 60_000);
    const answered = JSON.parse(answerer.stdout.match(/answered:(.*)/)![1]!);

    expect(parked.savedWhenSeen, `answerer saw ${JSON.stringify(answered)}`).toBe(true);
    expect(answered.error).toBeUndefined();
    expect(answered.chunks).toContain('tool-result');
    expect(answered.chunks.at(-1)).toBe('finish');
    // The resumed run's second approval must also only appear once it is saved.
    expect(answered.second).toEqual({ toolCallId: 'call-2', savedWhenSeen: true });
    expect(answered.chunks.filter((type: string) => type === 'tool-result')).toHaveLength(2);

    await waitForLine(answerer, 'thread-approval:', 10_000);
    const threadApproval = JSON.parse(answerer.stdout.match(/thread-approval:(.*)/)![1]!);
    expect(threadApproval.savedWhenSeen).toBe(true);
  });
});
