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

  it('reports its maxDeliveryAttempts: 5 by default, the configured value, or Infinity when disabled', () => {
    expect(new ValkeyStreamsPubSub().maxDeliveryAttempts).toBe(5);
    expect(new ValkeyStreamsPubSub({ maxDeliveryAttempts: 8 }).maxDeliveryAttempts).toBe(8);
    expect(new ValkeyStreamsPubSub({ maxDeliveryAttempts: Infinity }).maxDeliveryAttempts).toBe(Infinity);
    const quiet = { debug: () => {}, warn: () => {} };
    expect(new ValkeyStreamsPubSub({ maxDeliveryAttempts: 0, logger: quiet }).maxDeliveryAttempts).toBe(Infinity);
  });
});
