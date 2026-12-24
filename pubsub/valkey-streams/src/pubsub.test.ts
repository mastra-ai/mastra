import { randomUUID } from 'node:crypto';
import type { Event, EventCallback } from '@mastra/core/events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createClient } from './client';
import type { ValkeyStreamsPubSubConfig } from './index';
import { ValkeyStreamsPubSub } from './index';

const VALKEY_URL = process.env.VALKEY_URL ?? 'valkey://localhost:6381';

function makeEvent(overrides: Partial<Omit<Event, 'id' | 'createdAt'>> = {}): Omit<Event, 'id' | 'createdAt'> {
  return { type: 'test', data: {}, runId: 'run-1', ...overrides };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  if (!predicate()) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Captures invocations of a callback for assertions, with an auto-acking variant. */
function captureCalls() {
  const calls: Array<{ event: Event }> = [];
  const cbAutoAck: EventCallback = (event, ack) => {
    calls.push({ event });
    void ack?.();
  };
  return { calls, cbAutoAck };
}

async function rawCommand(args: string[]): Promise<unknown> {
  const raw = createClient({ url: VALKEY_URL });
  await raw.connect();
  try {
    return await raw.command(args);
  } finally {
    await raw.quit();
  }
}

describe('ValkeyStreamsPubSub', () => {
  let pubsubs: ValkeyStreamsPubSub[] = [];
  // Instances in one test share a prefix, so they see the same streams and leases.
  let keyPrefix: string;

  beforeEach(() => {
    keyPrefix = `pubsub-${randomUUID()}`;
  });
  afterEach(async () => {
    await Promise.allSettled(pubsubs.map(p => p.close()));
    pubsubs = [];
  });

  function createPubSub(config: ValkeyStreamsPubSubConfig = {}): ValkeyStreamsPubSub {
    const ps = new ValkeyStreamsPubSub({ url: VALKEY_URL, keyPrefix, blockMs: 200, ...config });
    pubsubs.push(ps);
    return ps;
  }

  describe('fan-out (no group)', () => {
    it('does not deliver across different topics', async () => {
      const ps = createPubSub();
      const topicA = `t-${randomUUID()}`;
      const topicB = `t-${randomUUID()}`;
      const a = captureCalls();
      const b = captureCalls();

      await ps.subscribe(topicA, a.cbAutoAck);
      await ps.subscribe(topicB, b.cbAutoAck);
      await ps.publish(topicA, makeEvent());

      await waitFor(() => a.calls.length === 1);
      await sleep(300);
      expect(b.calls).toHaveLength(0);
    });
  });

  describe('subscription start position', () => {
    it('skips existing events when a new consumer group starts from latest', async () => {
      const ps = createPubSub();
      const topic = `t-${randomUUID()}`;
      const received = captureCalls();

      await ps.publish(topic, makeEvent({ type: 'backlog' }));
      await ps.subscribe(topic, received.cbAutoAck, { group: 'live-tail', startFrom: 'latest' });
      await sleep(300);
      expect(received.calls).toHaveLength(0);

      await ps.publish(topic, makeEvent({ type: 'live' }));
      await waitFor(() => received.calls.length === 1);
      expect(received.calls[0]!.event.type).toBe('live');
    });

    it('does not reset an existing consumer group when startFrom is latest', async () => {
      const ps = createPubSub();
      const topic = `t-${randomUUID()}`;
      const first = captureCalls();
      const resumed = captureCalls();

      await ps.publish(topic, makeEvent({ type: 'first' }));
      await ps.subscribe(topic, first.cbAutoAck, { group: 'existing' });
      await waitFor(() => first.calls.length === 1);
      await ps.unsubscribe(topic, first.cbAutoAck);

      await ps.publish(topic, makeEvent({ type: 'while-detached' }));
      await ps.subscribe(topic, resumed.cbAutoAck, { group: 'existing', startFrom: 'latest' });

      await waitFor(() => resumed.calls.length === 1);
      expect(resumed.calls[0]!.event.type).toBe('while-detached');
    });
  });

  describe('group (competing consumers)', () => {
    it('delivers each message to exactly one subscriber in the group', async () => {
      const ps = createPubSub();
      const topic = `t-${randomUUID()}`;
      const a = captureCalls();
      const b = captureCalls();

      await ps.subscribe(topic, a.cbAutoAck, { group: 'workers' });
      await ps.subscribe(topic, b.cbAutoAck, { group: 'workers' });

      const N = 6;
      for (let i = 0; i < N; i++) await ps.publish(topic, makeEvent({ type: `msg-${i}` }));

      await waitFor(() => a.calls.length + b.calls.length === N, 8000);
      await sleep(300);
      expect(a.calls.length).toBeGreaterThan(0);
      expect(b.calls.length).toBeGreaterThan(0);
      const allIds = [...a.calls, ...b.calls].map(c => c.event.id);
      expect(allIds).toHaveLength(N);
      expect(new Set(allIds).size).toBe(N);
    });
  });

  describe('ack/nack/redelivery', () => {
    it('async handler that rejects is treated as nack and redelivered', async () => {
      const ps = createPubSub({ redeliveryDelayMs: 20 });
      const topic = `t-${randomUUID()}`;
      const seenAttempts: number[] = [];

      const cb: EventCallback = async (event, ack) => {
        seenAttempts.push(event.deliveryAttempt ?? 0);
        // Reject without calling ack/nack: the transport nacks on the handler's behalf.
        if ((event.deliveryAttempt ?? 1) < 2) throw new Error('boom');
        await ack?.();
      };

      await ps.subscribe(topic, cb, { group: 'async-retry-group' });
      await ps.publish(topic, makeEvent({ type: 'flaky-async' }));

      await waitFor(() => seenAttempts.length >= 2, 8000);
      await sleep(300);
      expect(seenAttempts).toEqual([1, 2]);
    });

    it('flush waits for in-flight publishes', async () => {
      const ps = createPubSub();
      const topic = `t-${randomUUID()}`;

      const promises = [
        ps.publish(topic, makeEvent({ type: 'a' })),
        ps.publish(topic, makeEvent({ type: 'b' })),
        ps.publish(topic, makeEvent({ type: 'c' })),
      ];
      await ps.flush();

      expect(Number(await rawCommand(['XLEN', `${keyPrefix}:${topic}`]))).toBe(3);
      await Promise.all(promises);
    });
  });

  describe('lifecycle', () => {
    it('subscribe() on a closed instance throws', async () => {
      const ps = createPubSub();
      const topic = `t-${randomUUID()}`;
      await ps.publish(topic, makeEvent());
      await ps.close();
      const cap = captureCalls();
      await expect(ps.subscribe(topic, cap.cbAutoAck)).rejects.toThrow(/cannot subscribe on closed client/);
    });

    it('close() is idempotent', async () => {
      const ps = createPubSub();
      const topic = `t-${randomUUID()}`;
      await ps.publish(topic, makeEvent());
      await ps.close();
      await expect(ps.close()).resolves.toBeUndefined();
    });

    it('unsubscribe() for an unknown callback is a no-op', async () => {
      const ps = createPubSub();
      const cap = captureCalls();
      await expect(ps.unsubscribe(`t-${randomUUID()}`, cap.cbAutoAck)).resolves.toBeUndefined();
    });
  });

  describe('late-join semantics', () => {
    it('subscribe after publish in a fresh group still receives the published message', async () => {
      const producer = createPubSub();
      const consumer = createPubSub();
      const topic = `t-${randomUUID()}`;

      await producer.publish(topic, makeEvent({ type: 'before-subscribe' }));

      const cap = captureCalls();
      await consumer.subscribe(topic, cap.cbAutoAck, { group: `late-${randomUUID()}` });

      await waitFor(() => cap.calls.length === 1);
      expect(cap.calls[0]!.event.type).toBe('before-subscribe');
    });

    it('an existing group keeps its own checkpoint and does not replay history', async () => {
      const ps = createPubSub();
      const topic = `t-${randomUUID()}`;
      const groupName = `existing-${randomUUID()}`;

      await ps.publish(topic, makeEvent({ type: 'event-1' }));
      // A long-running group whose checkpoint is already past event-1.
      await rawCommand(['XGROUP', 'CREATE', `${keyPrefix}:${topic}`, groupName, '$']);
      await ps.publish(topic, makeEvent({ type: 'event-2' }));

      const cap = captureCalls();
      await ps.subscribe(topic, cap.cbAutoAck, { group: groupName });

      await waitFor(() => cap.calls.length >= 1);
      await sleep(200);
      expect(cap.calls.map(c => c.event.type)).toEqual(['event-2']);
    });
  });

  describe('nack max-delivery cap', () => {
    it('drops the event after maxDeliveryAttempts and stops redelivering', async () => {
      const warns: string[] = [];
      const ps = createPubSub({
        maxDeliveryAttempts: 3,
        redeliveryDelayMs: 20,
        logger: { debug: () => {}, warn: (msg: unknown) => void warns.push(String(msg)) },
      });
      const topic = `t-cap-${randomUUID()}`;
      const group = `g-cap-${randomUUID()}`;
      const attempts: number[] = [];
      await ps.subscribe(
        topic,
        (event, _ack, nack) => {
          attempts.push(event.deliveryAttempt ?? 1);
          void nack?.();
        },
        { group },
      );
      await ps.publish(topic, makeEvent({ type: 'poison' }));

      await waitFor(() => attempts.length >= 3);
      await sleep(500);
      expect(attempts).toEqual([1, 2, 3]);
      expect(warns.some(w => /max delivery attempts/.test(w))).toBe(true);
      // The dropped event is acknowledged, not left pending for a reclaim.
      const raw = createClient({ url: VALKEY_URL });
      await raw.connect();
      try {
        expect(await raw.xPendingRange(`${keyPrefix}:${topic}`, group, 10)).toHaveLength(0);
      } finally {
        await raw.quit();
      }
    });

    it('Infinity disables the cap (events keep redelivering)', async () => {
      const ps = createPubSub({ maxDeliveryAttempts: Infinity, redeliveryDelayMs: 0 });
      const topic = `t-cap-inf-${randomUUID()}`;
      let attempts = 0;
      await ps.subscribe(
        topic,
        (_event, _ack, nack) => {
          attempts++;
          void nack?.();
        },
        { group: `g-cap-inf-${randomUUID()}` },
      );
      await ps.publish(topic, makeEvent({ type: 'poison-inf' }));

      // Past the default cap of 5.
      await waitFor(() => attempts >= 8, 10_000);
      expect(attempts).toBeGreaterThanOrEqual(8);
    });

    it('warns and treats 0 as Infinity for back-compat', async () => {
      const warns: string[] = [];
      const ps = createPubSub({
        maxDeliveryAttempts: 0,
        logger: { debug: () => {}, warn: (msg: unknown) => void warns.push(String(msg)) },
      });
      expect(warns.some(w => /maxDeliveryAttempts=0/.test(w))).toBe(true);
      expect(ps.maxDeliveryAttempts).toBe(Infinity);
    });
  });

  describe('unsubscribe scoping', () => {
    it('the same callback can subscribe to two topics; unsubscribing one keeps the other', async () => {
      const ps = createPubSub();
      const seen: string[] = [];
      // EventCallback does not receive the topic, so the event type names it.
      const cb: EventCallback = (event, ack) => {
        seen.push(event.type);
        void ack?.();
      };
      const topicA = `t-A-${randomUUID()}`;
      const topicB = `t-B-${randomUUID()}`;
      await ps.subscribe(topicA, cb);
      await ps.subscribe(topicB, cb);

      await ps.publish(topicA, makeEvent({ type: 'a-1' }));
      await ps.publish(topicB, makeEvent({ type: 'b-1' }));
      await waitFor(() => seen.length === 2);

      await ps.unsubscribe(topicA, cb);

      await ps.publish(topicA, makeEvent({ type: 'a-2' }));
      await ps.publish(topicB, makeEvent({ type: 'b-2' }));
      await waitFor(() => seen.includes('b-2'));
      await sleep(300);
      expect(seen).not.toContain('a-2');
    });
  });

  describe('lease', () => {
    it('grants a lease when the key is free', async () => {
      const ps = createPubSub();
      const key = `lease-${randomUUID()}`;
      const result = await ps.acquireLease(key, 'owner-a', 5000);
      expect(result).toEqual({ acquired: true, owner: 'owner-a' });
      expect(await ps.getLeaseOwner(key)).toBe('owner-a');
    });

    it('denies a lease while another owner holds it, across instances', async () => {
      const psA = createPubSub();
      const psB = createPubSub();
      const key = `lease-${randomUUID()}`;

      const a = await psA.acquireLease(key, 'owner-a', 5000);
      const b = await psB.acquireLease(key, 'owner-b', 5000);

      expect(a).toEqual({ acquired: true, owner: 'owner-a' });
      expect(b).toEqual({ acquired: false, owner: 'owner-a' });
      expect(await psB.getLeaseOwner(key)).toBe('owner-a');
    });

    it('lets exactly one of two racing instances win', async () => {
      const psA = createPubSub();
      const psB = createPubSub();
      const key = `lease-${randomUUID()}`;

      const [a, b] = await Promise.all([
        psA.acquireLease(key, 'owner-a', 5000),
        psB.acquireLease(key, 'owner-b', 5000),
      ]);

      const winners = [a, b].filter(r => r.acquired);
      const losers = [a, b].filter(r => !r.acquired);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]!.owner).toBe(winners[0]!.owner);
    });

    it('lets the same owner re-acquire (idempotent, refreshes TTL)', async () => {
      const ps = createPubSub();
      const key = `lease-${randomUUID()}`;
      await ps.acquireLease(key, 'owner-a', 300);
      await sleep(150);
      const again = await ps.acquireLease(key, 'owner-a', 1000);
      expect(again).toEqual({ acquired: true, owner: 'owner-a' });
      // Past the first 300ms window, inside the refreshed one.
      await sleep(300);
      expect(await ps.getLeaseOwner(key)).toBe('owner-a');
    });

    it('expires the lease after TTL and lets a new owner acquire it', async () => {
      const psA = createPubSub();
      const psB = createPubSub();
      const key = `lease-${randomUUID()}`;

      const a = await psA.acquireLease(key, 'owner-a', 100);
      expect(a.acquired).toBe(true);
      await sleep(200);

      const b = await psB.acquireLease(key, 'owner-b', 5000);
      expect(b).toEqual({ acquired: true, owner: 'owner-b' });
      expect(await psB.getLeaseOwner(key)).toBe('owner-b');
    });

    it('does not release a lease held by a different owner', async () => {
      const psA = createPubSub();
      const psB = createPubSub();
      const key = `lease-${randomUUID()}`;

      await psA.acquireLease(key, 'owner-a', 5000);
      await psB.releaseLease(key, 'owner-b');
      expect(await psA.getLeaseOwner(key)).toBe('owner-a');
    });

    it('releases a lease the caller owns', async () => {
      const ps = createPubSub();
      const key = `lease-${randomUUID()}`;
      await ps.acquireLease(key, 'owner-a', 5000);
      await ps.releaseLease(key, 'owner-a');
      expect(await ps.getLeaseOwner(key)).toBeUndefined();
    });

    it('renews a lease the caller owns', async () => {
      const ps = createPubSub();
      const key = `lease-${randomUUID()}`;
      await ps.acquireLease(key, 'owner-a', 200);
      await sleep(100);
      expect(await ps.renewLease(key, 'owner-a', 1000)).toBe(true);

      // Past the original expiry, inside the renewed window.
      await sleep(200);
      expect(await ps.getLeaseOwner(key)).toBe('owner-a');
    });

    it('fails to renew a lease held by a different owner', async () => {
      const psA = createPubSub();
      const psB = createPubSub();
      const key = `lease-${randomUUID()}`;
      await psA.acquireLease(key, 'owner-a', 5000);
      expect(await psB.renewLease(key, 'owner-b', 5000)).toBe(false);
      expect(await psA.getLeaseOwner(key)).toBe('owner-a');
    });

    it('fails to renew a lease that has expired', async () => {
      const ps = createPubSub();
      const key = `lease-${randomUUID()}`;
      await ps.acquireLease(key, 'owner-a', 100);
      await sleep(200);
      expect(await ps.renewLease(key, 'owner-a', 1000)).toBe(false);
    });

    it('transfers a lease from the current owner to a new owner', async () => {
      const ps = createPubSub();
      const key = `lease-${randomUUID()}`;
      await ps.acquireLease(key, 'owner-a', 5000);
      expect(await ps.transferLease(key, 'owner-a', 'owner-b', 5000)).toBe(true);
      expect(await ps.getLeaseOwner(key)).toBe('owner-b');
    });

    it('does not transfer a lease the caller does not own', async () => {
      const ps = createPubSub();
      const key = `lease-${randomUUID()}`;
      await ps.acquireLease(key, 'owner-a', 5000);
      expect(await ps.transferLease(key, 'someone-else', 'owner-b', 5000)).toBe(false);
      expect(await ps.getLeaseOwner(key)).toBe('owner-a');
    });

    it('does not transfer a lease that has expired', async () => {
      const ps = createPubSub();
      const key = `lease-${randomUUID()}`;
      await ps.acquireLease(key, 'owner-a', 100);
      await sleep(200);
      expect(await ps.transferLease(key, 'owner-a', 'owner-b', 5000)).toBe(false);
      expect(await ps.getLeaseOwner(key)).toBeUndefined();
    });

    it('resets the TTL to the full window on transfer', async () => {
      const ps = createPubSub();
      const key = `lease-${randomUUID()}`;
      await ps.acquireLease(key, 'owner-a', 200);
      await sleep(100);
      expect(await ps.transferLease(key, 'owner-a', 'owner-b', 1000)).toBe(true);
      // Past the original 200ms expiry, inside the transferred 1000ms window.
      await sleep(200);
      expect(await ps.getLeaseOwner(key)).toBe('owner-b');
    });

    it('returns undefined owner for a non-existent key', async () => {
      const ps = createPubSub();
      expect(await ps.getLeaseOwner(`lease-${randomUUID()}`)).toBeUndefined();
    });
  });

  describe('localOnly publish', () => {
    it('delivers to subscribers in the same process without round-tripping through Valkey', async () => {
      const ps = createPubSub();
      const topic = `t-${randomUUID()}`;
      const a = captureCalls();
      await ps.subscribe(topic, a.cbAutoAck);

      // Through Valkey the payload would be JSON-serialized and lose its prototype.
      class Holder {
        constructor(public readonly value: string) {}
        describe() {
          return `holder(${this.value})`;
        }
      }
      const holder = new Holder('alpha');
      await ps.publish(topic, makeEvent({ type: 'local', data: { holder } }), { localOnly: true });

      await waitFor(() => a.calls.length === 1);
      const delivered = a.calls[0]!.event.data.holder as Holder;
      expect(delivered).toBe(holder);
      expect(delivered.describe()).toBe('holder(alpha)');
      expect(Number(await rawCommand(['XLEN', `${keyPrefix}:${topic}`]))).toBe(0);
    });

    it('does not leak local-only events to other processes', async () => {
      const psA = createPubSub();
      const psB = createPubSub();
      const topic = `t-${randomUUID()}`;
      const remote = captureCalls();
      await psB.subscribe(topic, remote.cbAutoAck);

      await psA.publish(topic, makeEvent({ type: 'private' }), { localOnly: true });

      await sleep(250);
      expect(remote.calls).toHaveLength(0);
    });

    it('unsubscribe stops local delivery too', async () => {
      const ps = createPubSub();
      const topic = `t-${randomUUID()}`;
      const a = captureCalls();
      await ps.subscribe(topic, a.cbAutoAck);
      await ps.unsubscribe(topic, a.cbAutoAck);

      await ps.publish(topic, makeEvent(), { localOnly: true });

      await sleep(100);
      expect(a.calls).toHaveLength(0);
    });
  });
});
