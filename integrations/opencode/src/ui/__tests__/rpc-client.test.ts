import { afterEach, describe, expect, it, vi } from 'vitest';
import { status } from '../../__tests__/__fixtures__/status.js';
import { pluginRpc, serverMissing, unavailableReason } from '../rpc-client.js';
import type { MastraOmClient, RpcHost } from '../rpc-client.js';

// A location lists no plugins until `activate`, as a cold one does while loading. Calls reject
// with plain objects, as the promise client does.
function fakeClient() {
  const active = new Set<string>();
  const lists: string[] = [];
  const unused = () => Promise.reject(new Error('not used in this test'));
  const rpc: MastraOmClient = {
    'status.get': async (_input, options) => {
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
  const client: RpcHost = {
    rpc: () => rpc,
    plugin: {
      list: async input => {
        const directory = input?.location?.directory ?? '';
        lists.push(directory);
        return { data: active.has(directory) ? [{ id: 'mastra-om' }] : [] };
      },
    },
  };
  const call = pluginRpc(client);
  return {
    lists,
    activate: (directory: string) => active.add(directory),
    deactivate: (directory: string) => active.delete(directory),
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
  it('waits for a cold location once, and again after it answers that the server part is missing', async () => {
    vi.useFakeTimers();
    const fake = fakeClient();
    setTimeout(() => fake.activate('/repo'), 60);
    expect(await fake.call('/repo')).toMatchObject({ status: { sessionID: 'ses_a' } });
    const first = fake.lists.length;
    expect(first).toBeGreaterThan(1);
    await fake.call('/repo');
    expect(fake.lists).toHaveLength(first);

    // The host dropped the idle location; it comes back cold.
    fake.deactivate('/repo');
    expect(await fake.call('/repo')).toMatchObject({ type: 'rpc.unavailable' });
    setTimeout(() => fake.activate('/repo'), 60);
    expect(await fake.call('/repo')).toMatchObject({ status: { sessionID: 'ses_a' } });
    expect(fake.lists.length).toBeGreaterThan(first + 1);
  });

  it('polls a location without any plugin once, until a call there succeeds', async () => {
    vi.useFakeTimers();
    const fake = fakeClient();
    expect(await fake.call('/remote')).toMatchObject({ type: 'rpc.unavailable' });
    const polled = fake.lists.length;
    expect(polled).toBeGreaterThan(10);
    await fake.call('/remote');
    expect(fake.lists).toHaveLength(polled);

    // The user adds the plugin to the project while OpenCode runs.
    fake.activate('/remote');
    expect(await fake.call('/remote')).toMatchObject({ status: { sessionID: 'ses_a' } });
    // A later cold start is waited for again.
    fake.deactivate('/remote');
    await fake.call('/remote');
    setTimeout(() => fake.activate('/remote'), 60);
    expect(await fake.call('/remote')).toMatchObject({ status: { sessionID: 'ses_a' } });
    expect(fake.lists.length).toBeGreaterThan(polled);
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
