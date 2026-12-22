import { afterEach, describe, expect, it, vi } from 'vitest';
import { status } from '../../__tests__/__fixtures__/status.js';
import { pluginRpc, serverMissing, unavailableReason } from '../rpc-client.js';
import type { MastraOmClient, RpcHost } from '../rpc-client.js';

// A location answers `rpc.unavailable` until `activate`, as a cold one does while loading. Calls
// reject with plain objects, as the promise client does.
function fakeClient() {
  const active = new Set<string>();
  const calls: string[] = [];
  const unused = () => Promise.reject(new Error('not used in this test'));
  const rpc: MastraOmClient = {
    'status.get': async (_input, options) => {
      calls.push(options?.location?.directory ?? '');
      if (!active.has(options?.location?.directory ?? '')) {
        return Promise.reject({ type: 'rpc.unavailable', message: 'RPC is unavailable' });
      }
      return { status: status(), activity: [] };
    },
    'observations.get': unused,
    'settings.get': unused,
    'settings.set': unused,
    attach: unused,
    detach: unused,
    clear: unused,
    events: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: unused }) }), on: () => () => {} },
  };
  const client: RpcHost = { rpc: () => rpc };
  const call = pluginRpc(client);
  return {
    calls,
    activate: (directory: string) => active.add(directory),
    // Lets any wait run out under fake timers; returns the answer or the rejection.
    async call(directory: string) {
      const pending = call['status.get']({ sessionID: 'ses_a' }, { location: { directory } }).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(6_000);
      return pending;
    },
  };
}

afterEach(() => void vi.useRealTimers());

describe('plugin RPC client', () => {
  it('sends a call that meets a cold location again for about 5 s', async () => {
    vi.useFakeTimers();
    const fake = fakeClient();
    setTimeout(() => fake.activate('/repo'), 3_000);
    expect(await fake.call('/repo')).toMatchObject({ status: { sessionID: 'ses_a' } });
    expect(await fake.call('/remote')).toMatchObject({ type: 'rpc.unavailable' });
    // Every 250 ms from 0 to 5 s.
    expect(fake.calls.filter(directory => directory === '/remote')).toHaveLength(21);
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
