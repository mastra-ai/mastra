import { randomUUID } from 'node:crypto';
import type { Event, EventCallback } from '@mastra/core/events';
import { createClient } from 'redis';
import type { RedisClientType } from 'redis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RedisStreamsPubSubConfig } from './index';
import { RedisStreamsPubSub } from './index';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6381';

function makeEvent(overrides: Partial<Omit<Event, 'id' | 'createdAt'>> = {}): Omit<Event, 'id' | 'createdAt'> {
  return { type: 'test', data: {}, runId: 'run-1', ...overrides };
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  if (!predicate()) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe('RedisStreamsPubSub reclaim loop', () => {
  let pubsubs: RedisStreamsPubSub[] = [];

  function createPubSub(extra: Partial<RedisStreamsPubSubConfig> = {}): RedisStreamsPubSub {
    const ps = new RedisStreamsPubSub({
      url: REDIS_URL,
      blockMs: 200,
      // Aggressive settings so a reclaim pass is a few hundred ms, not 60s.
      reclaimIdleMs: 200,
      reclaimIntervalMs: 100,
      ...extra,
    });
    pubsubs.push(ps);
    return ps;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(pubsubs.map(p => p.close()));
    pubsubs = [];
  });

  it('does not self-redeliver an in-flight message before ack', async () => {
    // A single grouped consumer whose handler runs longer than reclaimIdleMs
    // and spans several reclaim ticks must be invoked exactly once.
    const ps = createPubSub();
    const topic = `t-${randomUUID()}`;

    let deliveries = 0;
    const cb: EventCallback = async (_event, ack) => {
      deliveries++;
      await sleep(800);
      void ack?.();
    };
    await ps.subscribe(topic, cb, { group: `inflight-${randomUUID()}` });
    await ps.publish(topic, makeEvent({ type: 'long-running' }));

    await sleep(1500);
    expect(deliveries).toBe(1);
  });

  it('does not redeliver during the ack-time settlement window', async () => {
    // The in-flight guard must be cleared only AFTER Redis settles the entry.
    // Slow down the settle script (a grouped ack runs it to check the consumer
    // still holds the entry) on every client so the window between ack() being
    // called and the entry leaving the PEL spans several reclaim ticks. Only
    // the settle script is slowed (it alone uses pcall): a slowed claim would
    // land after the settle and find nothing, whatever the guard did.
    const realCreate = createClient;
    vi.spyOn(await import('redis'), 'createClient').mockImplementation(((opts: any) => {
      const client = realCreate(opts) as RedisClientType;
      const origEval = client.eval.bind(client);
      (client as any).eval = async (...args: Parameters<typeof origEval>) => {
        if (String(args[0]).includes('redis.pcall("XPENDING"')) await sleep(500);
        return origEval(...args);
      };
      return client;
    }) as any);

    const ps = createPubSub();
    const topic = `t-${randomUUID()}`;

    let deliveries = 0;
    const cb: EventCallback = async (_event, ack) => {
      deliveries++;
      void ack?.();
    };
    await ps.subscribe(topic, cb, { group: `ackwin-${randomUUID()}` });
    await ps.publish(topic, makeEvent({ type: 'ack-window' }));

    await sleep(1500);
    expect(deliveries).toBe(1);
  });

  it('leaves a stalled in-flight entry idle so a sibling can reclaim it', async () => {
    // Consumer A's handler never settles. Its own reclaim loop must not touch
    // the entry (a claim resets the idle clock, which would starve siblings),
    // so B — subscribing later in the same group — reclaims it. A is never
    // invoked a second time.
    const ps = createPubSub();
    const topic = `t-${randomUUID()}`;
    const group = `stalled-${randomUUID()}`;

    let deliveriesA = 0;
    const cbA: EventCallback = () => {
      deliveriesA++;
      // intentionally never ack/nack
    };
    await ps.subscribe(topic, cbA, { group });
    await ps.publish(topic, makeEvent({ type: 'sticky' }));
    await waitFor(() => deliveriesA === 1, 5000);

    // Let A's reclaim loop tick several times against its own pending entry
    // before B exists. If A were claiming-and-skipping, the entry's idle time
    // would be reset on each tick and never reach reclaimIdleMs for B.
    await sleep(700);

    const raw = createClient({ url: REDIS_URL }) as RedisClientType;
    await raw.connect();
    try {
      const [pending] = await raw.xPendingRange(`mastra:topic:${topic}`, group, '-', '+', 10);
      expect(pending).toBeDefined();
      // Never re-claimed by A: idle time kept running and the delivery
      // counter still reflects the single original XREADGROUP delivery.
      expect(Number(pending!.millisecondsSinceLastDelivery)).toBeGreaterThanOrEqual(600);
      expect(Number(pending!.deliveriesCounter)).toBe(1);
    } finally {
      await raw.quit();
    }

    const seenB: Event[] = [];
    const cbB: EventCallback = (event, ack) => {
      seenB.push(event);
      void ack?.();
    };
    await ps.subscribe(topic, cbB, { group });

    await waitFor(() => seenB.length >= 1, 3000);
    expect(seenB[0]!.type).toBe('sticky');
    expect(deliveriesA).toBe(1);
  });

  // Workflow recovery leaves evented runs to the broker only when `redeliversUnacked` is true, so the
  // getter must match whether a sibling actually gets a dead consumer's message.
  it.each([
    { reclaimIntervalMs: 100, redelivers: true },
    { reclaimIntervalMs: 0, redelivers: false },
  ])(
    'redeliversUnacked is $redelivers when reclaimIntervalMs is $reclaimIntervalMs',
    async ({ reclaimIntervalMs, redelivers }) => {
      const psA = createPubSub({ reclaimIntervalMs });
      const psB = createPubSub({ reclaimIntervalMs });
      const topic = `t-${randomUUID()}`;
      const group = `redeliver-${randomUUID()}`;

      let deliveriesA = 0;
      // A never settles the message, as a worker that died mid-step.
      await psA.subscribe(topic, () => void deliveriesA++, { group });
      await psA.publish(topic, makeEvent({ type: 'abandoned' }));
      await waitFor(() => deliveriesA === 1, 5000);

      let deliveriesB = 0;
      await psB.subscribe(topic, () => void deliveriesB++, { group });

      if (redelivers) {
        await waitFor(() => deliveriesB === 1, 3000);
      } else {
        // Five times reclaimIdleMs: a running reclaim loop would have handed the message over by now.
        await sleep(1000);
      }

      expect(psB.redeliversUnacked).toBe(redelivers);
      expect(deliveriesB).toBe(redelivers ? 1 : 0);
    },
  );

  // A worker that dies mid-handler never nacks, so only Redis sees the delivery. If the event kept
  // saying attempt 1, a message that kills every worker it reaches would be redelivered forever.
  // (COR-1611)
  it('counts each hand-over of an abandoned message as a delivery attempt', async () => {
    const topic = `t-${randomUUID()}`;
    const group = `abandoned-${randomUUID()}`;
    const attempts: number[] = [];
    // Each consumer takes one delivery and never settles it, as a worker that died mid-step.
    const abandon: EventCallback = event => void attempts.push(event.deliveryAttempt ?? 1);

    const first = createPubSub();
    await first.subscribe(topic, abandon, { group });
    await first.publish(topic, makeEvent({ type: 'kills-workers' }));
    await waitFor(() => attempts.length === 1, 5000);

    await createPubSub().subscribe(topic, abandon, { group });
    await waitFor(() => attempts.length === 2, 5000);
    await createPubSub().subscribe(topic, abandon, { group });
    await waitFor(() => attempts.length === 3, 5000);

    expect(attempts).toEqual([1, 2, 3]);
  });

  it('keeps counting from a reclaimed delivery when it is nacked', async () => {
    const topic = `t-${randomUUID()}`;
    const group = `reclaimed-nack-${randomUUID()}`;
    const attempts: number[] = [];

    const first = createPubSub();
    await first.subscribe(topic, event => void attempts.push(event.deliveryAttempt ?? 1), { group });
    await first.publish(topic, makeEvent({ type: 'kills-then-fails' }));
    await waitFor(() => attempts.length === 1, 5000);

    // The sibling that reclaims the abandoned delivery fails it; the retry must count both.
    await createPubSub().subscribe(
      topic,
      (event, _ack, nack) => {
        attempts.push(event.deliveryAttempt ?? 1);
        if (attempts.length === 2) void nack?.();
      },
      { group },
    );
    await waitFor(() => attempts.length === 3, 5000);

    expect(attempts).toEqual([1, 2, 3]);
  });

  // A worker can stall after listing an idle entry and before claiming it. If a sibling claims the
  // entry meanwhile and the entry goes idle again, the stalled claim still succeeds, so the attempt
  // it reports must count the sibling's delivery too.
  it('counts a sibling delivery that lands between listing an entry and claiming it', async () => {
    const topic = `t-${randomUUID()}`;
    const group = `delayed-claim-${randomUUID()}`;
    const attempts: Array<[string, number]> = [];
    // Every consumer takes its delivery and never settles it, as a worker that died mid-step.
    const abandon =
      (name: string): EventCallback =>
      event =>
        void attempts.push([name, event.deliveryAttempt ?? 1]);

    const first = createPubSub();
    await first.subscribe(topic, abandon('A'), { group });
    await first.publish(topic, makeEvent());
    await waitFor(() => attempts.length === 1, 5000);

    // B's writer holds its first non-empty pending listing until released.
    const client = createClient({ url: REDIS_URL }) as RedisClientType;
    const listPending = client.xPendingRange.bind(client);
    let listed = false;
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    client.xPendingRange = (async (...args: Parameters<typeof listPending>) => {
      const page = await listPending(...args);
      if (page.length > 0 && !listed) {
        listed = true;
        await released;
      }
      return page;
    }) as typeof client.xPendingRange;
    // Release B even if anything below fails, or closing B waits on its held reclaim pass.
    try {
      await createPubSub({ url: undefined, client }).subscribe(topic, abandon('B'), { group });
      await waitFor(() => listed, 5000);

      // C takes the entry over, then the entry goes idle again: twice reclaimIdleMs.
      await createPubSub().subscribe(topic, abandon('C'), { group });
      await waitFor(() => attempts.length === 2, 5000);
      await sleep(400);
    } finally {
      release();
    }
    await waitFor(() => attempts.length === 3, 5000);

    expect(attempts).toEqual([
      ['A', 1],
      ['C', 2],
      ['B', 3],
    ]);
  });

  it('does not let a sibling reclaim an entry whose handler keeps extending it', async () => {
    const psA = createPubSub({ inFlightTimeoutMs: 300 });
    const psB = createPubSub();
    const topic = `t-${randomUUID()}`;
    const group = `extend-${randomUUID()}`;

    let deliveriesA = 0;
    let acked = false;
    await psA.subscribe(
      topic,
      async (_event, ack, _nack, extend) => {
        deliveriesA++;
        const heartbeat = setInterval(() => void extend?.(), 80);
        await sleep(1200);
        clearInterval(heartbeat);
        await ack?.();
        acked = true;
      },
      { group },
    );
    await psA.publish(topic, makeEvent({ type: 'long' }));
    await waitFor(() => deliveriesA === 1, 5000);

    let deliveriesB = 0;
    await psB.subscribe(topic, () => void deliveriesB++, { group });

    await waitFor(() => acked, 5000);
    await sleep(400);
    expect(deliveriesA).toBe(1);
    expect(deliveriesB).toBe(0);
  });

  it('reports a lost delivery from extend once a sibling reclaimed it', async () => {
    const psA = createPubSub();
    const psB = createPubSub();
    const topic = `t-${randomUUID()}`;
    const group = `extend-lost-${randomUUID()}`;

    let extendA: (() => Promise<boolean | void>) | undefined;
    await psA.subscribe(topic, (_event, _ack, _nack, extend) => void (extendA = extend), { group });
    await psA.publish(topic, makeEvent({ type: 'long' }));
    await waitFor(() => extendA !== undefined, 5000);
    expect(await extendA!()).toBe(true);

    // A stops renewing, as a paused process would; B reclaims the idle entry.
    let deliveriesB = 0;
    await psB.subscribe(topic, () => void deliveriesB++, { group });
    await waitFor(() => deliveriesB === 1, 5000);

    expect(await extendA!()).toBe(false);
  });

  it('does not report a lost delivery when a renew races its own ack', async () => {
    const ps = createPubSub();
    const topic = `t-${randomUUID()}`;
    const group = `extend-ack-${randomUUID()}`;

    let settle: { ack: () => Promise<void>; extend: () => Promise<boolean | void> } | undefined;
    await ps.subscribe(topic, (_event, ack, _nack, extend) => void (settle = { ack: ack!, extend: extend! }), {
      group,
    });
    await ps.publish(topic, makeEvent({ type: 'long' }));
    await waitFor(() => settle !== undefined, 5000);

    const [, renewed] = await Promise.all([settle!.ack(), settle!.extend()]);
    expect(renewed).not.toBe(false);
  });

  it('nacks a hung handler on its behalf after inFlightTimeoutMs, honoring the attempt cap', async () => {
    // Single consumer, handler never settles. With inFlightTimeoutMs set the
    // reclaim loop must nack the entry itself: republish with deliveryAttempt
    // + 1 and ack the original. After maxDeliveryAttempts the event is
    // dropped, so total invocations equal the cap.
    const ps = createPubSub({ inFlightTimeoutMs: 300, maxDeliveryAttempts: 3 });
    const topic = `t-${randomUUID()}`;
    const group = `hung-${randomUUID()}`;

    const attempts: number[] = [];
    const cb: EventCallback = event => {
      attempts.push(event.deliveryAttempt ?? 1);
      // intentionally never ack/nack
    };
    await ps.subscribe(topic, cb, { group });
    await ps.publish(topic, makeEvent({ type: 'hung' }));

    await waitFor(() => attempts.length === 3, 5000);
    // Give the loop time to (wrongly) redeliver past the cap if it were going to.
    await sleep(800);
    expect(attempts).toEqual([1, 2, 3]);

    const raw = createClient({ url: REDIS_URL }) as RedisClientType;
    await raw.connect();
    try {
      // Every attempt was settled: nothing left pending in the group.
      const pending = await raw.xPendingRange(`mastra:topic:${topic}`, group, '-', '+', 10);
      expect(pending).toHaveLength(0);
    } finally {
      await raw.quit();
    }
  });

  it('recovers a hung fan-out (ungrouped) handler after inFlightTimeoutMs', async () => {
    // Fan-out subscriptions use a private group, so there is never a sibling
    // to reclaim from and inFlightTimeoutMs is their only recovery path. The
    // reclaim loop must still run its expiry pass for them.
    const ps = createPubSub({ inFlightTimeoutMs: 300, maxDeliveryAttempts: 3 });
    const topic = `t-${randomUUID()}`;

    const attempts: number[] = [];
    const cb: EventCallback = event => {
      attempts.push(event.deliveryAttempt ?? 1);
      // intentionally never ack/nack
    };
    await ps.subscribe(topic, cb);
    await ps.publish(topic, makeEvent({ type: 'hung-fanout' }));

    await waitFor(() => attempts.length === 3, 5000);
    await sleep(800);
    expect(attempts).toEqual([1, 2, 3]);
  });

  it('does not time out an in-flight handler that is merely slow', async () => {
    // inFlightTimeoutMs must be measured from delivery, and a handler that
    // settles before the deadline is never nacked or re-invoked.
    const ps = createPubSub({ inFlightTimeoutMs: 1500 });
    const topic = `t-${randomUUID()}`;

    let deliveries = 0;
    const cb: EventCallback = async (_event, ack) => {
      deliveries++;
      await sleep(600);
      void ack?.();
    };
    await ps.subscribe(topic, cb, { group: `slow-${randomUUID()}` });
    await ps.publish(topic, makeEvent({ type: 'slow' }));

    await sleep(2200);
    expect(deliveries).toBe(1);
  });

  it('scans past a full page of locally in-flight entries to reach a reclaimable one', async () => {
    // Locally in-flight entries stay in the PEL by design and are listed on
    // every tick. If more than one XPENDING page of them sort before a
    // reclaimable entry, a single fixed-size page would never reach it.
    const ps = createPubSub();
    const topic = `t-${randomUUID()}`;
    const group = `page-${randomUUID()}`;
    const streamKey = `mastra:topic:${topic}`;
    const IN_FLIGHT = 120;

    let hung = 0;
    let ghostDeliveries = 0;
    const cb: EventCallback = async (event, ack) => {
      if (event.type === 'ghost') {
        // Count only once the XACK has settled, so the forged pending entry
        // below cannot be raced away by the original ack.
        await ack?.();
        ghostDeliveries++;
        return;
      }
      hung++;
      // intentionally never ack/nack
    };
    await ps.subscribe(topic, cb, { group });
    for (let i = 0; i < IN_FLIGHT; i++) await ps.publish(topic, makeEvent({ type: 'hung' }));
    await waitFor(() => hung === IN_FLIGHT, 10_000);

    // The ghost entry sorts after all in-flight ones. Let the subscription
    // read + ack it, then forge a pending entry for it under a consumer that
    // no longer exists (XCLAIM FORCE re-adds an acked entry to the PEL).
    await ps.publish(topic, makeEvent({ type: 'ghost' }));
    await waitFor(() => ghostDeliveries === 1, 5000);
    const raw = createClient({ url: REDIS_URL }) as RedisClientType;
    await raw.connect();
    try {
      const [last] = await raw.xRevRange(streamKey, '+', '-', { COUNT: 1 });
      await raw.xClaim(streamKey, group, 'ghost-consumer', 0, [last!.id], { FORCE: true });
      const pendingBefore = await raw.xPendingRange(streamKey, group, '-', '+', 1000);
      expect(pendingBefore).toHaveLength(IN_FLIGHT + 1);
    } finally {
      await raw.quit();
    }

    // Reclaim must find the ghost's entry behind the 120 in-flight ones and
    // deliver it to the live handler.
    await waitFor(() => ghostDeliveries === 2, 5000);
    expect(hung).toBe(IN_FLIGHT);
  });

  it('does not nack on timeout once a sibling has reclaimed the entry', async () => {
    // A's handler hangs; before A's inFlightTimeoutMs elapses, B (same
    // group) reclaims the idle entry and starts processing it. A's timeout
    // must notice the entry is no longer owned by A and disown it locally —
    // NOT republish a duplicate and xAck B's pending entry out from under it.
    //
    // A's own reclaim threshold is set high so A cannot legitimately reclaim
    // the entry back from B while B holds it; that path is B's concern.
    const psA = createPubSub({ inFlightTimeoutMs: 1000, reclaimIdleMs: 5000 });
    const psB = createPubSub();
    const topic = `t-${randomUUID()}`;
    const group = `owner-${randomUUID()}`;
    const streamKey = `mastra:topic:${topic}`;

    const attemptsA: number[] = [];
    const cbA: EventCallback = event => {
      attemptsA.push(event.deliveryAttempt ?? 1);
      // intentionally never ack/nack
    };
    await psA.subscribe(topic, cbA, { group });
    await psA.publish(topic, makeEvent({ type: 'shared' }));
    await waitFor(() => attemptsA.length === 1, 5000);

    // B joins after the entry is idle >= B's reclaimIdleMs but before A's
    // timeout, and holds the message past A's timeout before acking.
    await sleep(400);
    const attemptsB: number[] = [];
    const cbB: EventCallback = async (event, ack) => {
      attemptsB.push(event.deliveryAttempt ?? 1);
      await sleep(1200);
      void ack?.();
    };
    await psB.subscribe(topic, cbB, { group });
    await waitFor(() => attemptsB.length === 1, 3000);

    // Cover A's timeout (t≈1000ms) and B's ack (t≈1600ms) with margin.
    await sleep(2000);
    expect(attemptsA).toEqual([1]);
    // B's reclaim is the entry's second delivery; the stream length below shows A republished nothing.
    expect(attemptsB).toEqual([2]);

    const raw = createClient({ url: REDIS_URL }) as RedisClientType;
    await raw.connect();
    try {
      // B's ack settled the only entry; nothing republished, nothing pending.
      expect(await raw.xPendingRange(streamKey, group, '-', '+', 10)).toHaveLength(0);
      expect(await raw.xLen(streamKey)).toBe(1);
    } finally {
      await raw.quit();
    }
  });

  // Worker A stalls on a step, B reclaims it and is still running it, then A
  // wakes up and settles it. A's XACK used to take the entry out of the
  // pending list under B, so nothing redelivered the step once B died, and a
  // late nack also published a second copy (COR-1614).
  it.each([
    { action: 'ack', topic: 'workflows' },
    { action: 'nack', topic: 'workflows' },
    { action: 'ack', topic: 'jobs' },
    { action: 'nack', topic: 'jobs' },
  ] as const)(
    'ignores a late $action from a worker that lost the event to a reclaim, on $topic',
    async ({ action, topic }) => {
      const keyPrefix = `late-settle-${randomUUID()}`;
      const streamKey = `${keyPrefix}:${topic}`;
      const group = 'mastra-orchestration';
      // A must not reclaim the entry back from B during the test.
      const psA = createPubSub({ keyPrefix, reclaimIdleMs: 60_000 });
      const psB = createPubSub({ keyPrefix });
      const deliveries: Array<{ worker: string; event: Event }> = [];
      let lateSettle: (() => Promise<void>) | undefined;
      await psA.subscribe(
        topic,
        (event, ack, nack) => {
          deliveries.push({ worker: 'A', event });
          lateSettle = action === 'ack' ? ack : nack;
        },
        { group },
      );
      await psA.publish(topic, makeEvent({ type: 'step' }));
      await waitFor(() => deliveries.length === 1, 5000);

      await psB.subscribe(topic, event => void deliveries.push({ worker: 'B', event }), { group });
      await waitFor(() => deliveries.length === 2, 5000);

      const raw = createClient({ url: REDIS_URL }) as RedisClientType;
      await raw.connect();
      try {
        const pendingFor = async () =>
          (await raw.xPendingRange(streamKey, group, '-', '+', 10)).map(p => `${p.id} ${p.consumer}`);
        const heldByB = await pendingFor();
        expect(heldByB).toHaveLength(1);

        await lateSettle!();
        // Long enough for a republished copy to reach A or B.
        await sleep(500);
        expect(deliveries.map(d => d.worker)).toEqual(['A', 'B']);
        expect(await raw.xLen(streamKey)).toBe(1);
        expect(await pendingFor()).toEqual(heldByB);

        // B stops without settling: the step still reaches another worker.
        await psB.close();
        const psC = createPubSub({ keyPrefix });
        let takenOver: Event | undefined;
        await psC.subscribe(
          topic,
          async (event, ack) => {
            await ack?.();
            takenOver = event;
          },
          { group },
        );
        await waitFor(() => takenOver !== undefined, 5000);
        expect(takenOver!.id).toBe(deliveries[0]!.event.id);
        // Third worker to receive the same entry: A, then B's reclaim, then C's.
        expect(takenOver!.deliveryAttempt).toBe(3);
        expect(await pendingFor()).toEqual([]);
      } finally {
        await raw.quit();
      }
    },
  );

  it('does not republish or xAck when a sibling claims the entry inside the timeout settlement', async () => {
    // The tightest possible race: the sibling's XCLAIM lands after the timeout
    // path has decided to nack but before the nack reaches Redis. A separate
    // ownership check followed by republish+xAck would still lose here; the
    // settlement must verify ownership and settle in one atomic Redis step.
    //
    // Simulate it by intercepting the write client's script call and moving
    // the entry to a sibling immediately before it is sent.
    const topic = `t-${randomUUID()}`;
    const group = `atomic-${randomUUID()}`;
    const streamKey = `mastra:topic:${topic}`;

    const raw = createClient({ url: REDIS_URL }) as RedisClientType;
    await raw.connect();

    let claimedInWindow = 0;
    const realCreate = createClient;
    vi.spyOn(await import('redis'), 'createClient').mockImplementation(((opts: any) => {
      const client = realCreate(opts) as RedisClientType;
      const origEval = client.eval.bind(client);
      (client as any).eval = async (...args: Parameters<typeof origEval>) => {
        const [pending] = await raw.xPendingRange(streamKey, group, '-', '+', 1);
        if (pending) {
          await raw.xClaim(streamKey, group, 'sibling', 0, [pending.id], { FORCE: true });
          claimedInWindow++;
        }
        return origEval(...args);
      };
      return client;
    }) as any);

    const ps = createPubSub({ inFlightTimeoutMs: 300, reclaimIdleMs: 60_000 });
    const attempts: number[] = [];
    const cb: EventCallback = event => {
      attempts.push(event.deliveryAttempt ?? 1);
      // intentionally never ack/nack
    };
    await ps.subscribe(topic, cb, { group });
    await ps.publish(topic, makeEvent({ type: 'atomic' }));
    await waitFor(() => attempts.length === 1, 5000);

    try {
      // Cover the timeout (t≈300ms) and its settlement with margin.
      await sleep(1000);

      expect(attempts).toEqual([1]);
      // Nothing republished, and the sibling still owns the untouched entry.
      expect(await raw.xLen(streamKey)).toBe(1);
      const pending = await raw.xPendingRange(streamKey, group, '-', '+', 10);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.consumer).toBe('sibling');
      expect(claimedInWindow).toBe(1);
    } finally {
      await raw.quit();
    }
  });
});
