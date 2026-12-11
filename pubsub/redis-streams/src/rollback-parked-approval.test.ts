import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/rollback-parked-approval.entry.ts');

// A deploy replaces a server while a tool approval is parked. If it rolls back from the evented engine to the
// plain one, the replacement replays the approval prompt but cannot resume a run the evented engine saved.
// Answering it must not hold the chat on that answer: the next message still gets a reply, and the tool never
// runs. A replacement on the same engine must still resume the parked run and run the tool once.
describe('tool approval answered on the server that replaced the evented one', () => {
  const storages: Array<Awaited<ReturnType<typeof makeStorageDir>>> = [];
  const processes: ManagedProcess[] = [];

  afterAll(async () => {
    for (const proc of processes) await killProcess(proc);
    for (const storage of storages) await storage.cleanup();
  });

  async function deploy(replacementEngine: 'plain' | 'evented') {
    const storage = await makeStorageDir('mastra-rollback-');
    storages.push(storage);
    const ledger = join(storage.dir, 'ran.log');
    const env = {
      REDIS_URL,
      KEY_PREFIX: `rollback-${randomUUID()}`,
      STORAGE_URL: storage.storageUrl,
      LEDGER: ledger,
      MASTRA_AGENT_THREAD_LEASE_TTL_MS: '2000',
      REPLACEMENT_ENGINE: replacementEngine,
    };
    const owner = spawnFixture({ entry: ENTRY, label: 'owner', env: { ...env, ROLE: 'owner' } });
    processes.push(owner);
    await waitForLine(owner, 'parked:', 60_000);
    await killProcess(owner);
    // A graceful stop, like a deploy, not the harness's SIGKILL fallback.
    expect(owner.proc.exitCode).toBe(0);

    const replacement = spawnFixture({ entry: ENTRY, label: 'replacement', env: { ...env, ROLE: 'replacement' } });
    processes.push(replacement);
    await waitForLine(replacement, 'result:', 90_000);
    return {
      result: JSON.parse(replacement.stdout.match(/result:(.*)/)![1]!),
      ran: existsSync(ledger) ? readFileSync(ledger, 'utf8').trim() : '',
    };
  }

  it('keeps the chat answering after the approval is answered on the plain server', async () => {
    const { result, ran } = await deploy('plain');
    expect(result).toMatchObject({
      armed: true,
      accepted: true,
      errors: ['AGENT_RESUME_NO_SNAPSHOT_FOUND'],
      sent: 'sent',
      replied: true,
      stillArmed: false,
    });
    expect(ran).toBe('');
  }, 180_000);

  it('resumes the parked run and runs the tool once on an evented replacement', async () => {
    const { result, ran } = await deploy('evented');
    expect(result).toMatchObject({
      armed: true,
      accepted: true,
      errors: [],
      sent: 'sent',
      replied: true,
      stillArmed: false,
    });
    expect(ran).toBe('replacement');
  }, 180_000);
});
