import { describe, expect, it } from 'vitest';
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
