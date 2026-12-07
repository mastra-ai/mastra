import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  killProcess,
  makeStorageDir,
  PACKAGE_DIR,
  REDIS_URL,
  spawnFixture,
  waitForLine,
} from '../test-fixtures/harness';
import type { ManagedProcess } from '../test-fixtures/harness';

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/channel-modal.entry.ts');

// A modal opened on one worker can be submitted to another behind a load balancer. The submit
// handler should still receive the thread the modal was opened from.
describe('Slack modal opened on one worker and submitted on another', () => {
  let storage: Awaited<ReturnType<typeof makeStorageDir>>;
  let workers: ManagedProcess[] = [];

  beforeEach(async () => {
    storage = await makeStorageDir('mastra-channel-modal-');
  });

  afterEach(async () => {
    await Promise.all(workers.map(w => killProcess(w)));
    workers = [];
    await storage?.cleanup();
  });

  async function openOnASubmitOnB(env: Record<string, string> = {}) {
    const ledger = join(storage.dir, 'ledger.log');
    const shared = {
      REDIS_URL,
      KEY_PREFIX: `channel-modal-${randomUUID()}`,
      STORAGE_URL: storage.storageUrl,
      LEDGER: ledger,
      CONTEXT_ID: randomUUID(),
      GO_AT: String(Date.now() + 8000),
      ...env,
    };
    workers = ['a', 'b'].map(role => spawnFixture({ entry: ENTRY, label: role, env: { ...shared, ROLE: role } }));
    await Promise.all(workers.map(w => waitForLine(w, 'ready', 20_000)));
    await Promise.all(workers.map(w => waitForLine(w, 'done', 30_000)));
    return existsSync(ledger) ? readFileSync(ledger, 'utf8').trim().split('\n') : [];
  }

  it('gives the submit handler the thread the modal was opened from', async () => {
    expect(await openOnASubmitOnB()).toEqual(['submit:slack:C1:1700000000.000100']);
  });

  it('loses the thread when the server cache is per process', async () => {
    expect(await openOnASubmitOnB({ CACHE: 'local' })).toEqual(['submit:none']);
  });
});
