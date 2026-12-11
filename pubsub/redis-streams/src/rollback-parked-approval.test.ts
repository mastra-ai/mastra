import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

// A deploy rolls back from the evented engine to the plain one while a tool approval is parked. The plain
// replacement replays the approval prompt but cannot resume a run the evented engine saved. Answering it must
// not hold the chat on that answer: the next message still gets a reply, and the tool never runs.
describe('tool approval answered after rolling back from the evented engine', () => {
  let storage: Awaited<ReturnType<typeof makeStorageDir>>;
  let owner: ManagedProcess | undefined;
  let replacement: ManagedProcess | undefined;

  beforeAll(async () => {
    storage = await makeStorageDir('mastra-rollback-');
  });

  afterAll(async () => {
    await killProcess(replacement);
    await killProcess(owner);
    await storage?.cleanup();
  });

  it('keeps the chat answering after the approval is answered on the plain server', async () => {
    const ledger = join(storage.dir, 'ran.log');
    const env = {
      REDIS_URL,
      KEY_PREFIX: `rollback-${randomUUID()}`,
      STORAGE_URL: storage.storageUrl,
      LEDGER: ledger,
      MASTRA_AGENT_THREAD_LEASE_TTL_MS: '2000',
    };
    owner = spawnFixture({ entry: ENTRY, label: 'owner', env: { ...env, ROLE: 'owner' } });
    await waitForLine(owner, 'parked:', 60_000);
    await killProcess(owner);
    // A graceful stop, like a deploy, not the harness's SIGKILL fallback.
    expect(owner.proc.exitCode).toBe(0);

    replacement = spawnFixture({ entry: ENTRY, label: 'replacement', env: { ...env, ROLE: 'replacement' } });
    await waitForLine(replacement, 'result:', 90_000);
    const result = JSON.parse(replacement.stdout.match(/result:(.*)/)![1]!);

    expect(result).toMatchObject({
      armed: true,
      accepted: true,
      errors: ['AGENT_RESUME_NO_SNAPSHOT_FOUND'],
      sent: 'sent',
      replied: true,
      stillArmed: false,
    });
    expect(existsSync(ledger) ? readFileSync(ledger, 'utf8').trim() : '').toBe('');
  }, 180_000);
});
