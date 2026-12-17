import { randomUUID } from 'node:crypto';
import type { EventCallback } from '@mastra/core/events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REDIS_URL } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

describe('RedisStreamsPubSub maxDeliveryAttempts', () => {
  it('reports the default cap of 5', () => {
    expect(new RedisStreamsPubSub().maxDeliveryAttempts).toBe(5);
  });

  it('reports a configured cap', () => {
    expect(new RedisStreamsPubSub({ maxDeliveryAttempts: 8 }).maxDeliveryAttempts).toBe(8);
  });

  it('reports Infinity when the cap is disabled, including the 0 back-compat value', () => {
    expect(new RedisStreamsPubSub({ maxDeliveryAttempts: Infinity }).maxDeliveryAttempts).toBe(Infinity);
    const quiet = { debug: () => {}, warn: () => {} };
    expect(new RedisStreamsPubSub({ maxDeliveryAttempts: 0, logger: quiet }).maxDeliveryAttempts).toBe(Infinity);
  });
});

describe('subscribe maxDeliveryAttempts', () => {
  const opened: RedisStreamsPubSub[] = [];
  const create = (options: ConstructorParameters<typeof RedisStreamsPubSub>[0] = {}) => {
    const ps = new RedisStreamsPubSub({
      url: REDIS_URL,
      keyPrefix: randomUUID(),
      blockMs: 50,
      redeliveryDelayMs: 0,
      ...options,
    });
    opened.push(ps);
    return ps;
  };

  afterEach(async () => {
    await Promise.all(opened.splice(0).map(ps => ps.close()));
  });

  // Nacks every delivery and records its attempt number.
  const alwaysNack = (attempts: (number | undefined)[]): EventCallback => {
    return async (event, _ack, nack) => {
      attempts.push(event.deliveryAttempt);
      await nack?.();
    };
  };

  it.each([
    { transportCap: 3, subscriptionCap: 7 },
    { transportCap: 5, subscriptionCap: 2 },
  ])(
    'a grouped subscription with cap $subscriptionCap gets that many deliveries on a transport capped at $transportCap',
    async ({ transportCap, subscriptionCap }) => {
      const ps = create({ maxDeliveryAttempts: transportCap });
      const attempts: (number | undefined)[] = [];
      await ps.subscribe('topic', alwaysNack(attempts), { group: 'workers', maxDeliveryAttempts: subscriptionCap });
      await ps.publish('topic', { type: 'test', runId: 'run', data: {} });

      await vi.waitFor(() => expect(attempts).toHaveLength(subscriptionCap), { timeout: 5_000 });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(attempts).toEqual(Array.from({ length: subscriptionCap }, (_, i) => i + 1));
    },
  );

  it('leaves other subscriptions on the transport cap', async () => {
    const ps = create({ maxDeliveryAttempts: 2 });
    const capped: (number | undefined)[] = [];
    const uncapped: (number | undefined)[] = [];
    await ps.subscribe('a', alwaysNack(capped), { group: 'workers' });
    await ps.subscribe('b', alwaysNack(uncapped), { group: 'workers', maxDeliveryAttempts: 4 });
    await ps.publish('a', { type: 'test', runId: 'run', data: {} });
    await ps.publish('b', { type: 'test', runId: 'run', data: {} });

    await vi.waitFor(() => expect(uncapped).toHaveLength(4), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(capped).toEqual([1, 2]);
    expect(uncapped).toEqual([1, 2, 3, 4]);
  });

  it('caps localOnly redeliveries at the subscription cap', async () => {
    const ps = create({ maxDeliveryAttempts: 2 });
    const attempts: (number | undefined)[] = [];
    await ps.subscribe('topic', alwaysNack(attempts), { group: 'workers', maxDeliveryAttempts: 4 });
    await ps.publish('topic', { type: 'test', runId: 'run', data: {} }, { localOnly: true });

    await vi.waitFor(() => expect(attempts).toHaveLength(4), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(attempts).toEqual([1, 2, 3, 4]);
  });

  it.each([0, -1, NaN])('rejects a subscription cap of %s', async cap => {
    const ps = create();
    await expect(ps.subscribe('topic', async () => {}, { group: 'workers', maxDeliveryAttempts: cap })).rejects.toThrow(
      /maxDeliveryAttempts must be >= 1/,
    );
  });
});
