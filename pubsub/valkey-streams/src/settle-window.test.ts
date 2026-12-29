import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { ValkeyStreamsClient } from './client';
import { ValkeyStreamsPubSub } from './index';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

afterEach(() => {
  vi.restoreAllMocks();
});

// The in-flight guard must be cleared only after the entry is settled. Slowing
// the settle script inside the client (it alone uses pcall) keeps the entry
// pending over several reclaim passes after ack() was called.
it('does not redeliver an entry while its ack is still being settled', async () => {
  const evalScript = ValkeyStreamsClient.prototype.eval;
  vi.spyOn(ValkeyStreamsClient.prototype, 'eval').mockImplementation(async function (
    this: ValkeyStreamsClient,
    ...args
  ) {
    if (args[0].includes('redis.pcall("XPENDING"')) await sleep(500);
    return evalScript.apply(this, args);
  });
  const pubsub = new ValkeyStreamsPubSub({
    url: process.env.VALKEY_URL ?? 'valkey://localhost:6381',
    keyPrefix: `settle-window-${randomUUID()}`,
    blockMs: 50,
    reclaimIdleMs: 200,
    reclaimIntervalMs: 100,
  });
  try {
    let deliveries = 0;
    await pubsub.subscribe(
      'topic',
      async (_event, ack) => {
        deliveries++;
        void ack?.();
      },
      { group: 'workers' },
    );
    await pubsub.publish('topic', { type: 'test', data: {}, runId: 'run-1' });
    await sleep(1_500);
    expect(deliveries).toBe(1);
  } finally {
    await pubsub.close();
  }
});
