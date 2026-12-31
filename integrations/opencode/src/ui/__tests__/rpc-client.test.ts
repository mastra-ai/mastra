import { afterEach, describe, expect, it, vi } from 'vitest';
import { retryCold, serverMissing, unavailableReason } from '../rpc-client.js';

afterEach(() => void vi.useRealTimers());

describe('plugin RPC client', () => {
  it('sends a call that meets a cold location again for about 5 s', async () => {
    vi.useFakeTimers();
    // Calls reject with plain objects, as the promise client does.
    const cold = () => Promise.reject({ type: 'rpc.unavailable', message: 'RPC is unavailable' });
    let loaded = false;
    setTimeout(() => (loaded = true), 3_000);
    const warmed = retryCold(() => (loaded ? Promise.resolve('answer') : cold()));
    await vi.advanceTimersByTimeAsync(3_250);
    expect(await warmed).toBe('answer');

    let calls = 0;
    const missing = retryCold(() => {
      calls++;
      return cold();
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await missing).toMatchObject({ type: 'rpc.unavailable' });
    // Every 250 ms from 0 to 5 s.
    expect(calls).toBe(21);
  });

  it.each([
    [{ type: 'rpc.unavailable', message: '' }, true, undefined],
    [{ type: 'rpc.method_not_found', message: '' }, true, undefined],
    [{ type: 'unavailable', message: '', data: { reason: 'Memory is off.' } }, false, 'Memory is off.'],
    [{ type: 'unavailable', message: '' }, false, ''],
    [new TypeError('fetch failed'), false, undefined],
  ])('reads %o as missing %s with reason %o', (error, missing, reason) => {
    expect(serverMissing(error)).toBe(missing);
    expect(unavailableReason(error)).toBe(reason);
  });
});
