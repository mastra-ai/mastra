import { afterEach, describe, expect, it, vi } from 'vitest';
import { status } from '../../test/tui/fixtures/status.js';
import { statusSchema } from '../rpc.js';
import { answered, pluginRpc, rpcError, serverMissing, unavailableReason } from './rpc-client.js';
import type { MastraOmClient, RpcHost } from './rpc-client.js';

/**
 * A fake OpenCode client limited to `rpc(definition)` and `plugin.list`. Calls reject the way the
 * promise client does, with a plain `{ type, message, data }` object. A location lists no plugins
 * until `activate` runs, as a cold location does while its plugins load.
 */
function fakeClient() {
  const active = new Set<string>();
  const lists: string[] = [];
  const calls: string[] = [];
  /** A method this test does not call. */
  const unused = () => Promise.reject(new Error('not used in this test'));
  const rpc: MastraOmClient = {
    'status.get': async (_input, options) => {
      const directory = options?.location?.directory ?? '';
      calls.push(directory);
      // The promise client rejects with a plain object, not an Error.
      if (!active.has(directory)) return Promise.reject({ type: 'rpc.unavailable', message: 'RPC is unavailable' });
      return { status: status(), activity: [] };
    },
    'observations.get': unused,
    'settings.get': unused,
    'settings.set': unused,
    attach: unused,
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
  return {
    client,
    lists,
    calls,
    activate: (directory: string) => active.add(directory),
    deactivate: (directory: string) => active.delete(directory),
  };
}

const at = (directory: string) => ({ location: { directory } });

afterEach(() => {
  vi.useRealTimers();
});

describe('plugin RPC client', () => {
  it('waits for a cold location to load its plugins before the first call', async () => {
    const fake = fakeClient();
    const rpc = pluginRpc(fake.client);
    setTimeout(() => fake.activate('/repo'), 60);
    const result = await rpc['status.get']({ sessionID: 'ses_a' }, at('/repo'));
    expect(statusSchema.parse(result.status).sessionID).toBe('ses_a');
    // The call went out only after the plugin list had entries.
    expect(fake.calls).toEqual(['/repo']);
    expect(fake.lists.length).toBeGreaterThan(1);
  });

  it('asks a loaded location for its plugins only once', async () => {
    const fake = fakeClient();
    fake.activate('/repo');
    const rpc = pluginRpc(fake.client);
    await rpc['status.get']({ sessionID: 'ses_a' }, at('/repo'));
    await rpc['status.get']({ sessionID: 'ses_a' }, at('/repo'));
    expect(fake.lists).toEqual(['/repo']);
  });

  it('looks again after a location answers that the server part is missing', async () => {
    const fake = fakeClient();
    fake.activate('/repo');
    const rpc = pluginRpc(fake.client);
    await rpc['status.get']({ sessionID: 'ses_a' }, at('/repo'));
    // The host dropped the idle location; it comes back cold.
    fake.deactivate('/repo');
    await expect(rpc['status.get']({ sessionID: 'ses_a' }, at('/repo'))).rejects.toMatchObject({
      type: 'rpc.unavailable',
    });
    setTimeout(() => fake.activate('/repo'), 60);
    await rpc['status.get']({ sessionID: 'ses_a' }, at('/repo'));
    expect(fake.lists.filter(directory => directory === '/repo').length).toBeGreaterThan(2);
  });

  it('keeps the cached wait per client, so two TUIs do not share it', async () => {
    const first = fakeClient();
    const second = fakeClient();
    first.activate('/repo');
    second.activate('/repo');
    await pluginRpc(first.client)['status.get']({ sessionID: 'ses_a' }, at('/repo'));
    await pluginRpc(second.client)['status.get']({ sessionID: 'ses_a' }, at('/repo'));
    expect(first.lists).toEqual(['/repo']);
    expect(second.lists).toEqual(['/repo']);
  });

  it('gives up waiting after five seconds and lets the call fail with its own error', async () => {
    vi.useFakeTimers();
    const fake = fakeClient();
    let settled: unknown;
    const rpc = pluginRpc(fake.client);
    void rpc['status.get']({ sessionID: 'ses_a' }, at('/never')).catch((error: unknown) => {
      settled = error;
    });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(settled).toBeUndefined();
    expect(fake.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toMatchObject({ type: 'rpc.unavailable' });
  });

  it('waits once on a location without any plugin, then calls it at once for a few minutes', async () => {
    vi.useFakeTimers();
    const fake = fakeClient();
    const rpc = pluginRpc(fake.client);
    /** Calls `status.get` there, lets the wait run out, and returns the rejection. */
    const call = async () => {
      const pending = rpc['status.get']({ sessionID: 'ses_a' }, at('/remote')).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(6_000);
      return pending;
    };

    expect(await call()).toMatchObject({ type: 'rpc.unavailable' });
    const polled = fake.lists.length;
    // The first call polled the empty list for the whole wait.
    expect(polled).toBeGreaterThan(10);

    // Refreshes and reconnects in the next minutes skip the poll.
    expect(await call()).toMatchObject({ type: 'rpc.unavailable' });
    expect(fake.lists.length).toBe(polled);
    expect(fake.calls).toEqual(['/remote', '/remote']);

    // Later the location is looked at again, in case the plugin was added.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await call();
    expect(fake.lists.length).toBeGreaterThan(polled);
  });

  it('drops the mark once the location answers, so a later cold start is waited for again', async () => {
    vi.useFakeTimers();
    const fake = fakeClient();
    const rpc = pluginRpc(fake.client);
    /** Calls `status.get` at `/project` and lets any wait run out. */
    const call = async () => {
      const pending = rpc['status.get']({ sessionID: 'ses_a' }, at('/project')).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(6_000);
      return pending;
    };
    expect(await call()).toMatchObject({ type: 'rpc.unavailable' });

    // The user adds the plugin to the project's config while OpenCode runs.
    fake.activate('/project');
    expect(await call()).toMatchObject({ status: { sessionID: 'ses_a' } });

    // The host drops the idle location; the next call waits for it to load again.
    fake.deactivate('/project');
    await call();
    const lists = fake.lists.length;
    setTimeout(() => fake.activate('/project'), 60);
    expect(await call()).toMatchObject({ status: { sessionID: 'ses_a' } });
    expect(fake.lists.length).toBeGreaterThan(lists);
  });

  it('drops the mark when an event shows the location runs the server part', async () => {
    vi.useFakeTimers();
    const fake = fakeClient();
    const rpc = pluginRpc(fake.client);
    /** Calls `status.get` at `/project`, lets any wait run out, and returns how many lists it took. */
    const listsFor = async () => {
      const before = fake.lists.length;
      const pending = rpc['status.get']({ sessionID: 'ses_a' }, at('/project')).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(6_000);
      await pending;
      return fake.lists.length - before;
    };
    expect(await listsFor()).toBeGreaterThan(10);
    // Marked: the next call skips the wait.
    expect(await listsFor()).toBe(0);

    answered(fake.client, at('/project').location);
    // The location counts as loaded; it is not listed again until a call finds it missing.
    expect(await listsFor()).toBe(0);
    expect(await listsFor()).toBeGreaterThan(10);
  });
});

describe('RPC errors', () => {
  it('reads the typed unavailable error of attach, clear and settings.set', () => {
    const typed = { type: 'unavailable', message: 'unavailable', data: { reason: 'Memory is off for this session.' } };
    expect(unavailableReason(typed)).toBe('Memory is off for this session.');
    expect(unavailableReason({ type: 'unavailable', message: 'unavailable' })).toBe('');
    expect(unavailableReason({ type: 'rpc.unavailable', message: 'RPC is unavailable' })).toBeUndefined();
    expect(unavailableReason(new Error('socket hang up'))).toBeUndefined();
  });

  it('tells a missing server part from other failures', () => {
    expect(serverMissing({ type: 'rpc.unavailable', message: '' })).toBe(true);
    expect(serverMissing({ type: 'rpc.method_not_found', message: '' })).toBe(true);
    expect(serverMissing({ type: 'unavailable', message: '' })).toBe(false);
    expect(serverMissing(new TypeError('fetch failed'))).toBe(false);
    expect(serverMissing(undefined)).toBe(false);
  });

  it('keeps only the fields an error has', () => {
    expect(rpcError({ type: 'rpc.internal', message: 'RPC call failed' })).toEqual({
      type: 'rpc.internal',
      message: 'RPC call failed',
    });
    expect(rpcError(new Error('boom'))).toEqual({ message: 'boom' });
    expect(rpcError('boom')).toEqual({});
  });
});
