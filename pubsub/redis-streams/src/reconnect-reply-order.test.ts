import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { makeResettingProxy, REDIS_URL, waitFor } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

// node-redis 5.12.3 could write queued commands into a connection that had
// already failed. They then waited for replies that never came, so after the
// next reconnect each reply resolved the command queued before it: a lease
// read returned another key's owner, and an event was delivered on the wrong
// topic. Fixed by node-redis 6.
describe('replies after the connection to Redis is reset', () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });

  it('answers every lease read with the owner of the lease it asked for', async () => {
    const realUrl = new URL(REDIS_URL);
    const proxy = makeResettingProxy({ host: realUrl.hostname, port: Number(realUrl.port || 6379) });
    cleanups.push(() => proxy.close());
    const pubsub = new RedisStreamsPubSub({
      url: `redis://127.0.0.1:${await proxy.listening}`,
      keyPrefix: `reply-order-${randomUUID()}`,
    });
    cleanups.push(() => pubsub.close());

    // Long keys, so the reads queued during an outage overflow the socket's
    // write buffer when a reconnect attempt sends them. The bug needs that.
    const leases = Array.from({ length: 20 }, (_, i) => ({ key: `${i}-${'x'.repeat(2000)}`, owner: `owner-${i}` }));
    for (const { key, owner } of leases) {
      expect(await pubsub.acquireLease(key, owner, 120_000)).toEqual({ acquired: true, owner });
    }

    let sent = 0;
    let answered = 0;
    let settled = 0;
    const wrong: Array<{ asked: string; got: string | undefined }> = [];
    const traffic = setInterval(() => {
      for (let i = 0; i < 10; i++) {
        const { key, owner } = leases[sent++ % leases.length]!;
        pubsub
          .getLeaseOwner(key)
          .then(
            got => {
              if (got === owner) answered += 1;
              else wrong.push({ asked: owner, got });
            },
            // Reads in flight on a connection that is reset are rejected.
            () => {},
          )
          .finally(() => (settled += 1));
      }
    }, 5);
    cleanups.push(async () => clearInterval(traffic));

    for (let round = 0; round < 3 && wrong.length === 0; round++) {
      await new Promise(resolve => setTimeout(resolve, 1_000));
      proxy.fail();
      await new Promise(resolve => setTimeout(resolve, 2_500));
      proxy.recover();
      // Reads issued from here on are answered once the client has reconnected.
      const sentAtRecovery = sent;
      const answeredAtRecovery = answered;
      await waitFor(async () => wrong.length > 0 || (settled >= sentAtRecovery && answered > answeredAtRecovery));
    }
    clearInterval(traffic);
    // Once a reply went to the wrong read, the reads behind it never settle.
    await waitFor(async () => wrong.length > 0 || settled === sent);

    expect(wrong.slice(0, 3)).toEqual([]);
  });
});
