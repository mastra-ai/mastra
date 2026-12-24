import { randomUUID } from 'node:crypto';
import type { Event, EventCallback } from '@mastra/core/events';
import { createClient } from 'redis';
import type { RedisClientType } from 'redis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RedisStreamsPubSubConfig } from './index';
import { RedisStreamsPubSub } from './index';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6381';

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise(r => setTimeout(r, 25));
  }
}

describe('RedisStreamsPubSub redelivery trimming', () => {
  let pubsubs: RedisStreamsPubSub[] = [];

  afterEach(async () => {
    await Promise.all(pubsubs.map(p => p.close()));
    pubsubs = [];
  });

  it.each(['nack', 'timeout'] as const)(
    'bounds stream growth when redelivering via %s',
    async mode => {
      // Redis trims `MAXLEN ~` in whole stream nodes (100 entries by default), so
      // redeliver well past one node to make an untrimmed stream obvious.
      const redeliveries = 350;
      const ps = new RedisStreamsPubSub({
        url: REDIS_URL,
        blockMs: 50,
        maxStreamLength: 10,
        maxDeliveryAttempts: redeliveries + 10,
        redeliveryDelayMs: 0,
        ...(mode === 'timeout' ? { inFlightTimeoutMs: 1, reclaimIntervalMs: 5 } : {}),
      });
      pubsubs.push(ps);
      const topic = `t-${randomUUID()}`;

      let deliveries = 0;
      const cb: EventCallback = (_event, _ack, nack) => {
        deliveries++;
        if (mode === 'nack') void nack?.();
      };
      await ps.subscribe(topic, cb, { group: 'g' });
      await ps.publish(topic, { type: 'test', data: {}, runId: 'run-1' });
      await waitFor(() => deliveries >= redeliveries, 60_000);

      const client = createClient({ url: REDIS_URL });
      await client.connect();
      try {
        const keys = await client.keys(`*${topic}*`);
        const lengths = await Promise.all(
          keys.map(k => client.type(k).then(t => (t === 'stream' ? client.xLen(k) : 0))),
        );
        expect(Math.max(...lengths)).toBeLessThan(redeliveries);
      } finally {
        await client.quit();
      }
    },
    90_000,
  );

  it('bounds stream growth when a late fan-out subscriber nacks replayed entries', async () => {
    const seeded = 300;
    const ps = new RedisStreamsPubSub({ url: REDIS_URL, blockMs: 50, maxStreamLength: 10 });
    pubsubs.push(ps);
    const topic = `t-${randomUUID()}`;
    const key = `mastra:topic:${topic}`;
    const raw = createClient({ url: REDIS_URL });
    await raw.connect();
    try {
      let acked = 0;
      await ps.subscribe(topic, async (_event, ack) => {
        acked++;
        await ack?.();
      });
      // Seed untrimmed entries directly so the late subscriber replays more than one
      // `MAXLEN ~` node; its republishes are the only writes that can trim the stream.
      for (let i = 0; i < seeded; i++) {
        const event = JSON.stringify({
          id: randomUUID(),
          type: 'test',
          data: {},
          runId: 'run-1',
          createdAt: new Date(),
        });
        await raw.xAdd(key, '*', { event });
      }
      await waitFor(() => acked >= seeded, 30_000);

      let republished = 0;
      await ps.subscribe(topic, async (event, ack, nack) => {
        if ((event.deliveryAttempt ?? 1) === 1) {
          await nack?.();
          republished++;
        } else {
          await ack?.();
        }
      });
      await waitFor(() => republished >= seeded, 30_000);

      expect(await raw.xLen(key)).toBeLessThan(seeded);
    } finally {
      await raw.quit();
    }
  }, 90_000);
});

/**
 * `MAXLEN ~` ignores pending lists, so under heavy traffic it trimmed a step
 * event a worker was still running, or one no worker had read yet, and
 * reclaiming a trimmed entry returns nothing: the run stayed `running`
 * forever (COR-1614). On the workflow queue topics the trim now keeps every
 * entry a named consumer group still needs.
 */
describe('trimming the workflow queue topics', () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  let raw: RedisClientType;

  beforeAll(async () => {
    raw = createClient({ url: REDIS_URL }) as RedisClientType;
    await raw.connect();
  });
  afterAll(async () => {
    await raw.quit();
  });
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });

  function makePubSub(keyPrefix: string, extra: Partial<RedisStreamsPubSubConfig> = {}): RedisStreamsPubSub {
    const ps = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix, blockMs: 50, maxStreamLength: 5, ...extra });
    cleanups.push(() => ps.close());
    return ps;
  }

  const event = (i: number) => ({ type: 'test', runId: 'run-1', data: { i } });
  // Past one stream node (at most 100 entries), so `MAXLEN ~` can drop the first node.
  const LATER = 149;

  it.each([
    ['published', 'mastra-orchestration'],
    ['nacked', 'mastra-orchestration'],
    // A caller's own group keeps its entries even when its name starts like a fan-out group's.
    ['published', '__fanout-jobs'],
  ] as const)(
    'keeps an event a worker is still handling while %s later events pass the cap, so another worker gets it after the first stops (group %s)',
    async (mode, group) => {
      const keyPrefix = `trim-held-${randomUUID()}`;
      const key = `${keyPrefix}:workflows`;
      const holder = makePubSub(keyPrefix);
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      let held: Event | undefined;
      let waiting = 0;
      let handled = 0;
      await holder.subscribe(
        'workflows',
        async (ev, ack, nack) => {
          // The first event's step outlives the burst.
          if (ev.data.i === 0) return void (held = ev);
          if (mode === 'nacked' && (ev.deliveryAttempt ?? 1) === 1) return await nack?.();
          // Keep the later events pending too, so the old trim had live entries to drop.
          waiting++;
          await gate;
          await ack?.();
          handled++;
        },
        { group },
      );
      for (let i = 0; i <= LATER; i++) await holder.publish('workflows', event(i));
      await waitFor(() => held !== undefined && waiting === LATER, 30_000);
      release();
      await waitFor(() => handled === LATER, 30_000);

      const live = await raw.xRange(key, '-', '+');
      expect(live.map(entry => (JSON.parse(entry.message.event!) as Event).id)).toEqual([held!.id]);

      await holder.close();
      let takenOver: Event | undefined;
      const sibling = makePubSub(keyPrefix, { reclaimIdleMs: 200, reclaimIntervalMs: 100 });
      await sibling.subscribe(
        'workflows',
        async (ev, ack) => {
          await ack?.();
          takenOver = ev;
        },
        { group },
      );
      await waitFor(() => takenOver !== undefined, 10_000);
      expect(takenOver!.id).toBe(held!.id);
      expect(await raw.xLen(key)).toBe(0);
    },
    60_000,
  );

  // Trimming skips groups shaped like a private fan-out group's, so a caller can't take such a name.
  it('refuses a group named like a subscription without a group', async () => {
    const pubsub = makePubSub(`trim-reserved-${randomUUID()}`);
    await expect(
      pubsub.subscribe('workflows', async () => {}, { group: '__fanout-123e4567-e89b-42d3-a456-426614174000' }),
    ).rejects.toThrow(/reserved/);
  });

  it('keeps a backlog no worker has read yet, and warns once that the stream is over the cap', async () => {
    const keyPrefix = `trim-backlog-${randomUUID()}`;
    const key = `${keyPrefix}:workflows`;
    const group = 'mastra-orchestration';
    // The workers' group exists, but every worker is down.
    await raw.xGroupCreate(key, group, '$', { MKSTREAM: true });
    const warn = vi.fn();
    const publisher = makePubSub(keyPrefix, { logger: { warn } });
    for (let i = 0; i < LATER; i++) await publisher.publish('workflows', event(i));
    expect(await raw.xLen(key)).toBe(LATER);
    const untrimmed = warn.mock.calls.filter(([message]) => String(message).includes('not trimmed'));
    expect(untrimmed).toHaveLength(1);

    const received = new Set<number>();
    const worker = makePubSub(keyPrefix);
    await worker.subscribe(
      'workflows',
      async (ev, ack) => {
        await ack?.();
        received.add(ev.data.i as number);
      },
      { group },
    );
    await waitFor(() => received.size === LATER, 30_000);
    expect(await raw.xLen(key)).toBe(0);
  }, 60_000);

  // Every process reads workflows-finish through its own fan-out group, and a
  // crashed one leaves its group behind with nothing ever read again.
  it('bounds workflows-finish although a fan-out group left behind never reads again', async () => {
    const keyPrefix = `trim-fanout-${randomUUID()}`;
    const key = `${keyPrefix}:workflows-finish`;
    await raw.xGroupCreate(key, `__fanout-${randomUUID()}`, '$', { MKSTREAM: true });
    const warn = vi.fn();
    const ps = makePubSub(keyPrefix, { logger: { warn } });
    let acked = 0;
    await ps.subscribe('workflows-finish', async (_ev, ack) => {
      await ack?.();
      acked++;
    });
    const published = 350;
    for (let i = 0; i < published; i++) await ps.publish('workflows-finish', event(i));
    await waitFor(() => acked === published, 30_000);

    // `MAXLEN ~` trims whole stream nodes of up to 100 entries.
    expect(await raw.xLen(key)).toBeLessThanOrEqual(5 + 100);
    expect(warn.mock.calls.filter(([message]) => String(message).includes('not trimmed'))).toEqual([]);
  }, 60_000);
});
