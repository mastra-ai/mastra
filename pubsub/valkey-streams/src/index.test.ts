import { describe, expect, it } from 'vitest';
import { ValkeyStreamsPubSub } from './index';

describe('ValkeyStreamsPubSub', () => {
  it('exposes pull delivery semantics', () => {
    const pubsub = new ValkeyStreamsPubSub();
    expect(pubsub.supportedModes).toEqual(['pull']);
    expect(pubsub.supportsOffsets).toBe(false);
  });

  it('rejects invalid stream idle TTL values', () => {
    expect(() => new ValkeyStreamsPubSub({ streamIdleTtlMs: Infinity })).toThrow(
      'streamIdleTtlMs must be a non-negative integer',
    );
  });

  // Node turns a timer delay it cannot represent into 1 ms, so such a budget
  // would cut off publishes that were about to succeed.
  it.each([Number.NaN, Infinity, -1, 2_147_483_648])('rejects a publishRetryBudgetMs of %s', budget => {
    expect(() => new ValkeyStreamsPubSub({ publishRetryBudgetMs: budget })).toThrow(
      'publishRetryBudgetMs must be a number of milliseconds from 0 to 2147483647',
    );
  });

  it('accepts a publishRetryBudgetMs of 0 and of the largest timer delay', () => {
    expect(() => new ValkeyStreamsPubSub({ publishRetryBudgetMs: 0 })).not.toThrow();
    expect(() => new ValkeyStreamsPubSub({ publishRetryBudgetMs: 2_147_483_647 })).not.toThrow();
  });

  it('reports its maxDeliveryAttempts: 5 by default, the configured value, or Infinity when disabled', () => {
    expect(new ValkeyStreamsPubSub().maxDeliveryAttempts).toBe(5);
    expect(new ValkeyStreamsPubSub({ maxDeliveryAttempts: 8 }).maxDeliveryAttempts).toBe(8);
    expect(new ValkeyStreamsPubSub({ maxDeliveryAttempts: Infinity }).maxDeliveryAttempts).toBe(Infinity);
    const quiet = { debug: () => {}, warn: () => {} };
    expect(new ValkeyStreamsPubSub({ maxDeliveryAttempts: 0, logger: quiet }).maxDeliveryAttempts).toBe(Infinity);
  });
});
