import { randomUUID } from 'node:crypto';
import type { Event, EventCallback } from '@mastra/core/events';
import { afterEach, describe, expect, it, vi } from 'vitest';
const VALKEY_URL = process.env.VALKEY_URL ?? 'valkey://localhost:6381';
import { ValkeyStreamsPubSub } from './index';

describe('grouped nack redelivery backoff', () => {
  const opened: ValkeyStreamsPubSub[] = [];
  const create = (options: ConstructorParameters<typeof ValkeyStreamsPubSub>[0] = {}) => {
    const ps = new ValkeyStreamsPubSub({ url: VALKEY_URL, keyPrefix: randomUUID(), blockMs: 50, ...options });
    opened.push(ps);
    return ps;
  };

  afterEach(async () => {
    await Promise.all(opened.splice(0).map(ps => ps.close()));
  });

  it('survives a dependency outage shorter than the backoff window', async () => {
    // mastra-ai/mastra#33137: a step-execution API returning 503 for ~150ms
    // exhausted maxDeliveryAttempts within milliseconds because nack
    // republished immediately.
    const ps = create({ maxDeliveryAttempts: 3, redeliveryDelayMs: 100 });
    // The outage starts at the first delivery, so slow connection setup
    // can't end it before the handler has seen it.
    let outageEndsAt: number | undefined;
    const deliveries: { at: number; attempt: number | undefined; nacked: boolean }[] = [];
    const cb: EventCallback = async (event, ack, nack) => {
      const at = performance.now();
      outageEndsAt ??= at + 150;
      const nacked = at < outageEndsAt;
      deliveries.push({ at, attempt: event.deliveryAttempt, nacked });
      if (nacked) await nack?.();
      else await ack?.();
    };
    await ps.subscribe('topic', cb, { group: 'workers' });
    await ps.publish('topic', { type: 'workflow.step.run', runId: 'run', data: {} });

    await vi.waitFor(() => expect(deliveries.at(-1)?.nacked).toBe(false), { timeout: 5_000 });
    expect(deliveries.filter(d => d.nacked).length).toBeGreaterThanOrEqual(1);
    expect(deliveries.length).toBeLessThanOrEqual(3);
    expect(deliveries.map(d => d.attempt)).toEqual(deliveries.map((_, i) => i + 1));
  });

  it('doubles the delay with each attempt', async () => {
    const ps = create({ maxDeliveryAttempts: 4, redeliveryDelayMs: 50 });
    const deliveries: number[] = [];
    const cb: EventCallback = async (_event, _ack, nack) => {
      deliveries.push(performance.now());
      await nack?.();
    };
    await ps.subscribe('topic', cb, { group: 'workers' });
    await ps.publish('topic', { type: 'test', runId: 'run', data: {} });

    await vi.waitFor(() => expect(deliveries).toHaveLength(4), { timeout: 5_000 });
    for (const [index, previous] of deliveries.slice(0, -1).entries()) {
      expect(deliveries[index + 1]! - previous).toBeGreaterThanOrEqual(50 * 2 ** index - 5);
    }
  });

  it('redelivers immediately with redeliveryDelayMs: 0', async () => {
    const ps = create({ maxDeliveryAttempts: 3, redeliveryDelayMs: 0 });
    const deliveries: number[] = [];
    const cb: EventCallback = async (_event, _ack, nack) => {
      deliveries.push(performance.now());
      await nack?.();
    };
    await ps.subscribe('topic', cb, { group: 'workers' });
    await ps.publish('topic', { type: 'test', runId: 'run', data: {} });

    await vi.waitFor(() => expect(deliveries).toHaveLength(3), { timeout: 5_000 });
    expect(deliveries[2]! - deliveries[0]!).toBeLessThan(500);
  });

  it('close() cuts a pending backoff short and still redelivers the event', async () => {
    const keyPrefix = randomUUID();
    const first = create({ keyPrefix, redeliveryDelayMs: 60_000 });
    let nacked!: () => void;
    const nackedOnce = new Promise<void>(resolve => {
      nacked = resolve;
    });
    // The first delivery is nacked. The closing reader may still read the
    // redelivery; it then either handles it or leaves it pending for the next
    // instance to reclaim. Either way it must be handled exactly once more.
    const redelivered: Event[] = [];
    const cb: EventCallback = (event, ack, nack) => {
      if (event.deliveryAttempt === 1) {
        void nack?.();
        nacked();
        return;
      }
      redelivered.push(event);
      void ack?.();
    };
    await first.subscribe('topic', cb, { group: 'workers' });
    await first.publish('topic', { type: 'test', runId: 'run', data: {} });
    await nackedOnce;

    const startedAt = performance.now();
    await first.close();
    expect(performance.now() - startedAt).toBeLessThan(2_000);

    const second = create({ keyPrefix, reclaimIdleMs: 200, reclaimIntervalMs: 100 });
    await second.subscribe(
      'topic',
      async (event, ack) => {
        redelivered.push(event);
        await ack?.();
      },
      { group: 'workers' },
    );
    await vi.waitFor(() => expect(redelivered).toHaveLength(1), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(redelivered).toHaveLength(1);
    expect(redelivered[0]).toMatchObject({ type: 'test', deliveryAttempt: 2 });
  });

  it('unsubscribe() cuts a pending backoff short', async () => {
    const ps = create({ redeliveryDelayMs: 60_000 });
    let nacked!: () => void;
    const nackedOnce = new Promise<void>(resolve => {
      nacked = resolve;
    });
    const cb: EventCallback = (_event, _ack, nack) => {
      void nack?.();
      nacked();
    };
    await ps.subscribe('topic', cb, { group: 'workers' });
    await ps.publish('topic', { type: 'test', runId: 'run', data: {} });
    await nackedOnce;

    const startedAt = performance.now();
    await ps.unsubscribe('topic', cb);
    await ps.close();
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it('keeps doubling a small redeliveryDelayMs until the 30s cap', async () => {
    const ps = create({ maxDeliveryAttempts: 8, redeliveryDelayMs: 1 });
    const deliveries: number[] = [];
    const cb: EventCallback = async (_event, _ack, nack) => {
      deliveries.push(performance.now());
      await nack?.();
    };
    await ps.subscribe('topic', cb, { group: 'workers' });
    await ps.publish('topic', { type: 'test', runId: 'run', data: {} });

    // Attempt 7 waits 2^6 = 64ms; an exponent stopped at 5 would wait 32ms.
    await vi.waitFor(() => expect(deliveries).toHaveLength(8), { timeout: 5_000 });
    expect(deliveries[7]! - deliveries[6]!).toBeGreaterThanOrEqual(64 - 5);
  });

  it('does not redeliver after a sibling reclaimed the entry during the backoff', async () => {
    // A sibling may reclaim and ack the entry while this consumer waits to
    // redeliver it. The delayed republish must then add no second copy.
    const keyPrefix = randomUUID();
    const options = { keyPrefix, redeliveryDelayMs: 1_000, reclaimIdleMs: 200, reclaimIntervalMs: 100 };
    const deliveries: (number | undefined)[] = [];
    const cb: EventCallback = (event, ack, nack) => {
      deliveries.push(event.deliveryAttempt);
      if (deliveries.length === 1) void nack?.();
      else void ack?.();
    };
    const a = create(options);
    const b = create(options);
    await a.subscribe('topic', cb, { group: 'workers' });
    await b.subscribe('topic', cb, { group: 'workers' });
    await a.publish('topic', { type: 'test', runId: 'run', data: {} });

    await vi.waitFor(() => expect(deliveries).toHaveLength(2), { timeout: 5_000 });
    // Outlast the nacking consumer's backoff, then some.
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(deliveries).toHaveLength(2);
  });

  it('rejects a negative redeliveryDelayMs', () => {
    expect(() => new ValkeyStreamsPubSub({ url: VALKEY_URL, redeliveryDelayMs: -1 })).toThrow(/redeliveryDelayMs/);
  });
});
