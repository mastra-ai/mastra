import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pluginRpc } from './gui-rpc.js';
import type { MastraOmClient, RpcHost } from './gui-rpc.js';

/**
 * A client of a server whose location runs no plugin at all: its plugin list stays empty and
 * every RPC call answers `rpc.unavailable`, as the host does. Counts both.
 */
function emptyLocation() {
  const counts = { list: 0, calls: 0 };
  /** The host's answer to a call on a location without the server part. */
  const reject = () => {
    counts.calls++;
    // The promise client rejects with a plain object, not an Error.
    return Promise.reject({ type: 'rpc.unavailable', message: 'RPC is unavailable: mastra-om' });
  };
  const rpc: MastraOmClient = {
    'status.get': reject,
    'observations.get': reject,
    'settings.get': reject,
    'settings.set': reject,
    attach: reject,
    clear: reject,
    events: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: reject }) }), on: () => () => {} },
  };
  const client: RpcHost = {
    rpc: () => rpc,
    plugin: {
      list: async () => {
        counts.list++;
        return { data: [] };
      },
    },
  };
  return { client, counts };
}

/** Calls `status.get`, lets the cold-location wait run out under fake timers, and returns the rejection. */
async function call(client: RpcHost): Promise<unknown> {
  const pending = pluginRpc(client)['status.get']({ sessionID: 'ses_a' }, { location: { directory: '/remote' } }).catch(
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(6_000);
  return pending;
}

describe('desktop RPC client on a location without plugins', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('waits for the plugin list once, then answers at once for a few minutes', async () => {
    const { client, counts } = emptyLocation();

    expect(await call(client)).toMatchObject({ type: 'rpc.unavailable' });
    const polled = counts.list;
    // The first call polled the empty list for the whole wait.
    expect(polled).toBeGreaterThan(10);

    // Refreshes and reconnects in the next minutes skip the poll.
    expect(await call(client)).toMatchObject({ type: 'rpc.unavailable' });
    expect(counts.list).toBe(polled);
    expect(counts.calls).toBe(2);

    // Later the location is looked at again, in case the plugin was added.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await call(client);
    expect(counts.list).toBeGreaterThan(polled);
  });
});
