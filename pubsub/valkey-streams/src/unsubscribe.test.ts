import { randomUUID } from 'node:crypto';
import type { Event, EventCallback } from '@mastra/core/events';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from './client';
import type { ValkeyClientType } from './client';
import { ValkeyStreamsPubSub } from './index';

const VALKEY_URL = process.env.VALKEY_URL ?? 'valkey://localhost:6381';

// Lets a test hold or fail one call on the clients the pubsub creates, without
// reaching into private fields.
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

function makeEvent(overrides: Partial<Omit<Event, 'id' | 'createdAt'>> = {}): Omit<Event, 'id' | 'createdAt'> {
  return { type: 'test', data: {}, runId: 'run-1', ...overrides };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Track the reader clients a pubsub creates (every client after its writer) and
 * hold each reader's connect until `release` or `fail`, which keeps a
 * subscribe round trip in flight.
 */
function holdReaderConnect() {
  const gate = deferred();
  const connecting = deferred();
  const readers: Array<{ quits: number }> = [];
  let writerSeen = false;
  hooks.wrap = (client: ValkeyClientType) => {
    if (!writerSeen) {
      writerSeen = true;
      return client;
    }
    const reader = { quits: 0 };
    readers.push(reader);
    const connect = client.connect.bind(client);
    client.connect = async () => {
      connecting.resolve();
      await gate.promise;
      return connect();
    };
    const quit = client.quit.bind(client);
    client.quit = async () => {
      reader.quits++;
      return quit();
    };
    return client;
  };
  return {
    readers,
    connecting: connecting.promise,
    release: () => gate.resolve(),
    fail: (err: Error) => gate.reject(err),
  };
}

describe('ValkeyStreamsPubSub unsubscribe', () => {
  let admin: ValkeyClientType;
  let pubsubs: ValkeyStreamsPubSub[] = [];

  beforeAll(async () => {
    admin = createClient({ url: VALKEY_URL });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.quit();
  });
  afterEach(async () => {
    hooks.wrap = undefined;
    await Promise.allSettled(pubsubs.map(ps => ps.close()));
    pubsubs = [];
  });

  function createPubSub(config: ConstructorParameters<typeof ValkeyStreamsPubSub>[0] = {}) {
    // A unique client name lets CLIENT LIST count only this instance's connections.
    const name = `unsub-${randomUUID().slice(0, 8)}`;
    const keyPrefix = config.keyPrefix ?? `unsub-${randomUUID()}`;
    const ps = new ValkeyStreamsPubSub({
      valkeyOptions: { url: VALKEY_URL, clientName: name },
      blockMs: 200,
      reclaimIntervalMs: 0,
      ...config,
      keyPrefix,
    });
    pubsubs.push(ps);
    return { ps, name, keyPrefix };
  }

  async function connections(name: string): Promise<number> {
    const list = String(await admin.command(['CLIENT', 'LIST']));
    return list.split('\n').filter(line => line.includes(` name=${name} `)).length;
  }

  // GLIDE's close() returns before the server drops the socket, and a closed
  // client stays in CLIENT LIST for about 3s, so poll well past that.
  async function settledConnections(name: string, expected: number): Promise<number> {
    let count = await connections(name);
    for (const deadline = Date.now() + 10_000; Date.now() < deadline && count !== expected;) {
      await sleep(100);
      count = await connections(name);
    }
    return count;
  }

  async function groupNames(key: string): Promise<string[]> {
    try {
      return (await admin.xInfoGroups(key)).map(g => String(g.name));
    } catch {
      return [];
    }
  }

  /** Consumers of `group` that issued a read within the last `withinMs`. */
  async function activeConsumers(key: string, group: string, withinMs: number): Promise<string[]> {
    const reply = (await admin.command(['XINFO', 'CONSUMERS', key, group])) as Array<
      Array<{ key: unknown; value: unknown }>
    >;
    return (reply ?? [])
      .map(consumer => Object.fromEntries(consumer.map(({ key, value }) => [String(key), value])))
      .filter(consumer => Number(consumer.idle) < withinMs)
      .map(consumer => String(consumer.name));
  }

  // Before #pendingSubscribes, an unsubscribe issued while subscribe was still
  // wiring up the reader found nothing registered and returned. The subscribe
  // then registered a reader nothing would stop: the callback kept receiving
  // events and the connection stayed open until the process exited.
  it.each([
    { grouped: true, label: 'grouped' },
    { grouped: false, label: 'fan-out' },
  ])('tears down a $label subscription whose subscribe was in flight when unsubscribe ran', async ({ grouped }) => {
    const hold = holdReaderConnect();
    const { ps, name, keyPrefix } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const key = `${keyPrefix}:${topic}`;
    const group = grouped ? `workers-${randomUUID()}` : undefined;
    const received: Event[] = [];
    const cb: EventCallback = (event, ack) => {
      received.push(event);
      void ack?.();
    };

    const subscribing = ps.subscribe(topic, cb, group ? { group } : undefined);
    await hold.connecting;
    const stopping = ps.unsubscribe(topic, cb);
    hold.release();
    await Promise.all([subscribing, stopping]);

    await ps.publish(topic, makeEvent({ type: 'after-unsubscribe' }));
    await sleep(600);
    expect(received).toEqual([]);
    expect(hold.readers).toHaveLength(1);
    expect(hold.readers[0]!.quits).toBe(1);
    // Only the writer is left connected.
    expect(await settledConnections(name, 1)).toBe(1);
    if (group) {
      // The group is the caller's and stays, but nothing reads from it any more.
      expect(await groupNames(key)).toEqual([group]);
      expect(await activeConsumers(key, group, 500)).toEqual([]);
    } else {
      expect(await groupNames(key)).toEqual([]);
    }
  });

  it('close() tears down a subscription registered by an in-flight subscribe', async () => {
    const keyPrefix = `unsub-${randomUUID()}`;
    const publisher = createPubSub({ keyPrefix }).ps;
    const hold = holdReaderConnect();
    const { ps, name } = createPubSub({ keyPrefix });
    const topic = `t-${randomUUID()}`;
    const received: Event[] = [];
    const cb: EventCallback = (event, ack) => {
      received.push(event);
      void ack?.();
    };

    const subscribing = ps.subscribe(topic, cb);
    await hold.connecting;
    const closing = ps.close();
    hold.release();
    await Promise.all([subscribing, closing]);

    await publisher.publish(topic, makeEvent({ type: 'after-close' }));
    await sleep(600);
    expect(received).toEqual([]);
    expect(hold.readers[0]!.quits).toBe(1);
    expect(await settledConnections(name, 0)).toBe(0);
    expect(await groupNames(`${keyPrefix}:${topic}`)).toEqual([]);
  });

  it('resolves unsubscribe and close when the awaited in-flight subscribe rejects', async () => {
    const hold = holdReaderConnect();
    const { ps, name, keyPrefix } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const cb = vi.fn();

    const subscribing = ps.subscribe(topic, cb);
    await hold.connecting;
    const stopping = ps.unsubscribe(topic, cb);
    const closing = ps.close();
    hold.fail(new Error('connect refused'));

    await expect(subscribing).rejects.toThrow('connect refused');
    await expect(stopping).resolves.toBeUndefined();
    await expect(closing).resolves.toBeUndefined();
    await expect(ps.subscribe(topic, cb)).rejects.toThrow('closed');
    expect(cb).not.toHaveBeenCalled();
    expect(await settledConnections(name, 0)).toBe(0);
    // The failed subscribe drops the fan-out group it created before connecting.
    await expect.poll(() => groupNames(`${keyPrefix}:${topic}`)).toEqual([]);
  });

  it.each([
    { grouped: true, label: 'grouped' },
    { grouped: false, label: 'fan-out' },
  ])('opens one reader for concurrent $label subscribes of the same callback', async ({ grouped }) => {
    const hold = holdReaderConnect();
    const { ps, name, keyPrefix } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const group = grouped ? `workers-${randomUUID()}` : undefined;
    const received: Event[] = [];
    const cb: EventCallback = (event, ack) => {
      received.push(event);
      void ack?.();
    };

    const subscribes = Promise.all([0, 1, 2].map(() => ps.subscribe(topic, cb, group ? { group } : undefined)));
    await hold.connecting;
    hold.release();
    await subscribes;

    expect(hold.readers).toHaveLength(1);
    expect(await settledConnections(name, 2)).toBe(2);
    expect(await groupNames(`${keyPrefix}:${topic}`)).toHaveLength(1);
    await ps.publish(topic, makeEvent({ type: 'once' }));
    await expect.poll(() => received.length).toBe(1);
    await sleep(300);
    expect(received).toHaveLength(1);
  });

  // An entry a read already returned belongs to this consumer. Dropping the
  // rest of the batch on stop left those entries pending on a consumer that is
  // gone, so a grouped subscriber's siblings only got them after reclaimIdleMs
  // and a fan-out subscriber never did.
  it.each([
    { grouped: true, label: 'grouped' },
    { grouped: false, label: 'fan-out' },
  ])('still delivers a $label batch that was already acquired when stop ran', async ({ grouped }) => {
    const { ps, keyPrefix } = createPubSub({ blockMs: 1000 });
    const topic = `t-${randomUUID()}`;
    const group = `workers-${randomUUID()}`;
    for (let i = 0; i < 10; i++) await ps.publish(topic, makeEvent({ runId: String(i) }));

    const delivered: string[] = [];
    let stop: Promise<void> | undefined;
    const cb: EventCallback = (event, ack) => {
      delivered.push(event.runId);
      void ack?.();
      // Stop from inside the first delivery: the other nine entries came back
      // in the same read, so they must still be dispatched.
      if (delivered.length === 1) stop = ps.unsubscribe(topic, cb);
    };

    await ps.subscribe(topic, cb, grouped ? { group } : undefined);
    await expect.poll(() => stop !== undefined).toBe(true);
    await stop;

    expect(delivered).toEqual(Array.from({ length: 10 }, (_, i) => String(i)));
    if (grouped) {
      // Every entry was handed out and acknowledged, none left pending on the stopped consumer.
      await expect.poll(async () => (await admin.xPendingRange(`${keyPrefix}:${topic}`, group, 20)).length).toBe(0);
    }
  });

  // The evented engine unsubscribes its finish listener without awaiting it. A
  // close() right after quit the writer under that teardown, so the fan-out
  // group stayed on the stream, where it keeps acknowledged entries from being
  // deleted on the workflow queue topics.
  it('close() waits for an unsubscribe that is still tearing down', async () => {
    const { ps, name, keyPrefix } = createPubSub({ blockMs: 1000 });
    const topic = `t-${randomUUID()}`;
    const key = `${keyPrefix}:${topic}`;
    const cb: EventCallback = (_event, ack) => void ack?.();

    await ps.subscribe(topic, cb);
    expect(await groupNames(key)).toHaveLength(1);

    void ps.unsubscribe(topic, cb);
    await ps.close();

    expect(await groupNames(key)).toEqual([]);
    expect(await settledConnections(name, 0)).toBe(0);
  });
});
