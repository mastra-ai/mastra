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

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/channel-dedup.entry.ts');

// Slack delivers `app_mention` and `message.channels` for one mention, and a load balancer can route
// them to different workers. With Redis shared, only one worker should run the agent and reply. (#18877)
describe('Slack message delivered to two workers', () => {
  let storage: Awaited<ReturnType<typeof makeStorageDir>>;
  let workers: ManagedProcess[] = [];

  beforeEach(async () => {
    storage = await makeStorageDir('mastra-channel-dedup-');
  });

  afterEach(async () => {
    await Promise.all(workers.map(w => killProcess(w)));
    workers = [];
    await storage?.cleanup();
  });

  async function deliverToBothWorkers(env: Record<string, string> = {}) {
    const ledger = join(storage.dir, 'ledger.log');
    const shared = {
      REDIS_URL,
      KEY_PREFIX: `channel-dedup-${randomUUID()}`,
      STORAGE_URL: storage.storageUrl,
      LEDGER: ledger,
      MESSAGE_ID: `1712345678.${Date.now()}`,
      // Both workers start well after boot so their claims race.
      GO_AT: String(Date.now() + 8000),
      ...env,
    };
    workers = ['a', 'b'].map(role => spawnFixture({ entry: ENTRY, label: role, env: { ...shared, ROLE: role } }));
    await Promise.all(workers.map(w => waitForLine(w, 'ready', 20_000)));
    await Promise.all(workers.map(w => waitForLine(w, 'done', 30_000)));
    const lines = existsSync(ledger) ? readFileSync(ledger, 'utf8').trim().split('\n') : [];
    return {
      modelCalls: lines.filter(l => l.startsWith('model:')),
      posts: lines.filter(l => l.startsWith('post:')),
    };
  }

  it('runs the agent and replies once', async () => {
    const { modelCalls, posts } = await deliverToBothWorkers();

    expect(modelCalls).toHaveLength(1);
    expect(posts).toHaveLength(1);
    // The reply comes from the worker that ran the agent.
    expect(posts[0]!.split(':')[1]).toBe(modelCalls[0]!.split(':')[1]);
  });

  it('replies twice when the pubsub is process-local, as before', async () => {
    const { modelCalls, posts } = await deliverToBothWorkers({ PUBSUB: 'local' });

    expect(modelCalls.sort()).toEqual(['model:a', 'model:b']);
    expect(posts).toHaveLength(2);
  });
});
