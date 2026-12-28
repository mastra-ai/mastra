import { randomUUID } from 'node:crypto';
import type { Event } from '@mastra/core/events';
import { ClosingError, ConnectionError, TimeoutError } from '@valkey/valkey-glide';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeLoadingProxy, makeOutageProxy, VALKEY_URL, valkeyTarget } from '../test-fixtures/harness';
import { createClient } from './client';
import type { ValkeyClientType } from './client';
import { ValkeyStreamsPubSub } from './index';

// Lets one test slow a command on the clients the pubsub creates.
const hooks = vi.hoisted(() => ({ wrap: undefined as undefined | ((client: any) => any) }));
vi.mock('./client', async importOriginal => {
  const mod = await importOriginal<typeof import('./client')>();
  return {
    ...mod,
    createClient: (options: Parameters<typeof mod.createClient>[0]) => {
      const client = mod.createClient(options);
      return hooks.wrap ? hooks.wrap(client) : client;
    },
  };
});

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  hooks.wrap = undefined;
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

async function rawClient(url = VALKEY_URL): Promise<ValkeyClientType> {
  const raw = createClient({ url });
  await raw.connect();
  cleanups.push(() => raw.quit());
  return raw;
}

function createPubSub(port: number, keyPrefix: string) {
  const ps = new ValkeyStreamsPubSub({ url: `valkey://127.0.0.1:${port}`, keyPrefix, blockMs: 50 });
  cleanups.push(() => ps.close());
  return ps;
}

/** Wait for `promise` and return what it rejected with, or fail if it resolved. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (err: unknown) => err,
  );
}

// A caller whose lease lapsed during an error keeps waiting only when no other
// owner could have been granted the lease meanwhile, i.e. when Valkey refuses
// every client. A connection failure may affect only this caller.
describe('isUnavailableToAll', () => {
  it('is true for the LOADING reply of a server loading its dataset', async () => {
    const proxy = makeLoadingProxy(valkeyTarget());
    cleanups.push(() => proxy.close());
    const raw = await rawClient(`valkey://127.0.0.1:${await proxy.listening}`);
    const loading = proxy.load(500);
    cleanups.push(() => loading);

    const error = await rejection(raw.get(`connect-failure-${randomUUID()}`));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('BusyLoadingError');
    expect(new ValkeyStreamsPubSub().isUnavailableToAll(error)).toBe(true);
  });

  it('is false for a dropped connection and for a request timeout', async () => {
    const proxy = makeOutageProxy(valkeyTarget());
    cleanups.push(() => proxy.close());
    const raw = await rawClient(`valkey://127.0.0.1:${await proxy.listening}`);

    // A command in flight when the connection drops fails with a connection
    // error; later ones wait for a reconnect that cannot happen and time out.
    const blocked = rejection(raw.command(['BLPOP', `connect-failure-${randomUUID()}`, '2']));
    await new Promise(resolve => setTimeout(resolve, 100));
    await proxy.stop();
    const dropped = await blocked;
    const timedOut = await rejection(raw.get('key'));

    expect(dropped).toBeInstanceOf(ConnectionError);
    expect(timedOut).toBeInstanceOf(TimeoutError);
    const pubsub = new ValkeyStreamsPubSub();
    expect(pubsub.isUnavailableToAll(dropped)).toBe(false);
    expect(pubsub.isUnavailableToAll(timedOut)).toBe(false);
  });
});

// GLIDE rejects a first connect it cannot complete within its connection
// timeout (2 s by default) with a ClosingError. Keeping that rejected connect
// broke the pubsub for good: every later call got the same error.
describe('a first connect that fails', () => {
  it('does not keep the pubsub from working once Valkey is reachable', async () => {
    const proxy = makeOutageProxy(valkeyTarget());
    cleanups.push(() => proxy.close());
    const port = await proxy.listening;
    await proxy.stop();
    const keyPrefix = `connect-failure-${randomUUID()}`;
    const ps = createPubSub(port, keyPrefix);

    await expect(ps.publish('topic', { type: 'test', data: {}, runId: 'unreachable' })).rejects.toBeInstanceOf(
      ClosingError,
    );

    await proxy.start();
    const received: Event[] = [];
    await ps.subscribe('topic', async (event, ack) => {
      received.push(event);
      await ack?.();
    });
    cleanups.push(() => ps.clearTopic('topic'));
    await ps.publish('topic', { type: 'test', data: {}, runId: 'after-recovery' });
    await expect.poll(() => received.map(event => event.runId), { timeout: 5_000 }).toEqual(['after-recovery']);
  }, 15_000);
});

// Only a publish gets the long wait for a reply. If the commands a teardown
// sends (CLIENT UNBLOCK, the group destroy, a reclaim pass in flight) waited
// as long, close() during an outage would take minutes.
describe('close() while Valkey is unreachable', () => {
  it('resolves within seconds with a grouped and a fan-out subscription open', async () => {
    const proxy = makeOutageProxy(valkeyTarget());
    cleanups.push(() => proxy.close());
    const keyPrefix = `connect-failure-${randomUUID()}`;
    // A short reclaim interval keeps a reclaim pass in flight when close() runs.
    const ps = new ValkeyStreamsPubSub({
      url: `valkey://127.0.0.1:${await proxy.listening}`,
      keyPrefix,
      blockMs: 50,
      reclaimIntervalMs: 100,
    });
    cleanups.push(() => ps.close());
    const raw = await rawClient();
    cleanups.push(() => raw.del(`${keyPrefix}:grouped`));
    cleanups.push(() => raw.del(`${keyPrefix}:fanout`));
    await ps.subscribe('grouped', () => {}, { group: 'workers' });
    await ps.subscribe('fanout', () => {});

    await proxy.stop();
    await new Promise(resolve => setTimeout(resolve, 100));
    const startedAt = Date.now();
    await ps.close();

    expect(Date.now() - startedAt).toBeLessThan(3_000);
  }, 20_000);
});

// A fan-out subscription creates its private `__fanout-<uuid>` group with the
// writer, then connects a dedicated reader. When the reader cannot connect, no
// subscription owns the group, so nothing else would ever destroy it.
describe('a fan-out subscription whose reader cannot connect', () => {
  it.each(['topic', 'workflows'])(
    'leaves no fan-out group on the %s stream',
    async topic => {
      const proxy = makeOutageProxy(valkeyTarget());
      cleanups.push(() => proxy.close());
      const keyPrefix = `connect-failure-${randomUUID()}`;
      const ps = createPubSub(await proxy.listening, keyPrefix);
      const raw = await rawClient();
      const streamKey = `${keyPrefix}:${topic}`;
      cleanups.push(() => raw.del(streamKey));
      // Connect the writer first, so only the reader's connection is refused.
      await ps.publish(topic, { type: 'test', data: {}, runId: 'warmup' });
      expect(proxy.connections).toBe(1);
      await proxy.refuseNew();

      await expect(ps.subscribe(topic, () => {})).rejects.toBeInstanceOf(ClosingError);

      await expect.poll(() => raw.xInfoGroups(streamKey), { timeout: 2_000 }).toEqual([]);
    },
    15_000,
  );

  // The group is destroyed without holding up the subscribe's rejection, so a
  // close() right after must wait for that destroy before it quits the writer.
  // The destroy is slowed here the way a busy server would slow it.
  it.each(['topic', 'workflows'])(
    'leaves no fan-out group on the %s stream when close() follows at once',
    async topic => {
      const proxy = makeOutageProxy(valkeyTarget());
      cleanups.push(() => proxy.close());
      const keyPrefix = `connect-failure-${randomUUID()}`;
      const slow = () => new Promise(resolve => setTimeout(resolve, 150));
      hooks.wrap = (client: ValkeyClientType) => {
        const xGroupDestroy = client.xGroupDestroy.bind(client);
        client.xGroupDestroy = async (...args: Parameters<typeof xGroupDestroy>) => {
          await slow();
          return xGroupDestroy(...args);
        };
        // On a topic in deleteAcknowledgedTopics the destroy is a script.
        const evalScript = client.eval.bind(client);
        client.eval = async (...args: Parameters<typeof evalScript>) => {
          if (args[0].includes('"DESTROY"')) await slow();
          return evalScript(...args);
        };
        return client;
      };
      const ps = createPubSub(await proxy.listening, keyPrefix);
      hooks.wrap = undefined;
      const raw = await rawClient();
      const streamKey = `${keyPrefix}:${topic}`;
      cleanups.push(() => raw.del(streamKey));
      await ps.publish(topic, { type: 'test', data: {}, runId: 'warmup' });
      await proxy.refuseNew();

      const subscribing = rejection(ps.subscribe(topic, () => {}));
      // close() waits for the subscribe, which rejects once the reader's connect fails.
      await ps.close();

      expect(await subscribing).toBeInstanceOf(ClosingError);
      expect(await raw.xInfoGroups(streamKey)).toEqual([]);
    },
    15_000,
  );
});
