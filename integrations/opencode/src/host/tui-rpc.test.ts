import { describe, expect, it } from 'vitest';
import { status } from '../../test/fixtures/status.js';
import { statusSchema } from '../rpc.js';
import { pluginRpc, pluginsLoaded, rpcError, serverMissing, subscribeEvents, unavailableReason } from './tui-rpc.js';
import type { RpcHost } from './tui-rpc.js';

/**
 * A fake OpenCode client limited to `rpc(definition)` and `plugin.list`. Calls reject the way the
 * promise client does, with a plain `{ type, message, data }` object. A location lists no plugins
 * until `activate` runs, as a cold location does while its plugins load.
 */
function fakeClient() {
  const active = new Set<string>();
  const lists: string[] = [];
  const calls: string[] = [];
  const handlers = new Map<string, (event: { data: unknown }) => void>();
  const client = {
    plugin: {
      list: async (input?: { location?: { directory?: string } }) => {
        const directory = input?.location?.directory ?? '';
        lists.push(directory);
        return { location: { directory }, data: active.has(directory) ? [{ id: 'mastra-om' }] : [] };
      },
    },
    rpc: () => ({
      'status.get': async (_input: unknown, options?: { location?: { directory?: string } }) => {
        const directory = options?.location?.directory ?? '';
        calls.push(directory);
        // The promise client rejects with a plain object, not an Error.
        if (!active.has(directory)) return Promise.reject({ type: 'rpc.unavailable', message: 'RPC is unavailable' });
        return { status: status(), activity: [] };
      },
      events: {
        on: (name: string, handler: (event: { data: unknown }) => void) => {
          handlers.set(name, handler);
          return () => handlers.delete(name);
        },
      },
    }),
  } as unknown as RpcHost;
  return {
    client,
    lists,
    calls,
    handlers,
    activate: (directory: string) => active.add(directory),
    deactivate: (directory: string) => active.delete(directory),
  };
}

const at = (directory: string) => ({ location: { directory } });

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
    await pluginsLoaded(first.client, at('/repo').location);
    await pluginsLoaded(second.client, at('/repo').location);
    expect(first.lists).toEqual(['/repo']);
    expect(second.lists).toEqual(['/repo']);
  });

  it('gives up waiting after the load timeout and lets the call fail with its own error', async () => {
    const fake = fakeClient();
    const started = Date.now();
    await pluginsLoaded(fake.client, at('/never').location);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
  }, 10_000);

  it('passes events through untouched', () => {
    const fake = fakeClient();
    const rpc = pluginRpc(fake.client);
    const seen: unknown[] = [];
    const stop = subscribeEvents(rpc.events, {
      status: next => seen.push(next.phase),
      activity: entry => seen.push(entry.kind),
    });
    fake.handlers.get('status.changed')?.({ data: { status: status({ phase: 'observing' }) } });
    fake.handlers.get('activity')?.({ data: { sessionID: 'ses_a', at: 1, kind: 'activation', text: '' } });
    expect(seen).toEqual(['observing', 'activation']);
    stop();
    expect(fake.handlers.size).toBe(0);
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
