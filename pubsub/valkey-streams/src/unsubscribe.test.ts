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
 * hold the first `method` call of the writer or of a reader until `release` or
 * `fail`, which keeps a subscribe in flight at that step. `hold: 'reply'` lets
 * the server run the command and holds only its reply.
 */
function holdCall(
  role: 'writer' | 'reader',
  method: 'connect' | 'xGroupCreate' | 'xInfoGroups' | 'xRange',
  hold: 'call' | 'reply' = 'call',
) {
  const gate = deferred();
  const reached = deferred();
  const readers: Array<{ quits: number; reads: number }> = [];
  let writerSeen = false;
  let held = false;
  hooks.wrap = (client: any) => {
    const isWriter = !writerSeen;
    writerSeen = true;
    if (isWriter === (role === 'writer')) {
      const original = client[method].bind(client);
      client[method] = async (...args: unknown[]) => {
        if (held) return original(...args);
        held = true;
        const reply = hold === 'reply' ? await original(...args) : undefined;
        reached.resolve();
        await gate.promise;
        return hold === 'reply' ? reply : original(...args);
      };
    }
    if (isWriter) return client;
    const reader = { quits: 0, reads: 0 };
    readers.push(reader);
    const quit = client.quit.bind(client);
    client.quit = async () => {
      reader.quits++;
      return quit();
    };
    const xReadGroup = client.xReadGroup.bind(client);
    client.xReadGroup = async (...args: unknown[]) => {
      reader.reads++;
      return xReadGroup(...args);
    };
    return client;
  };
  return {
    readers,
    reached: reached.promise,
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
  ])('tears down a $label subscription whose reader was already opening when unsubscribe ran', async ({ grouped }) => {
    const hold = holdCall('reader', 'connect');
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
    await hold.reached;
    await ps.unsubscribe(topic, cb); // returns without waiting on the connect (#33468)
    hold.release();
    await subscribing;

    await ps.publish(topic, makeEvent({ type: 'after-unsubscribe' }));
    await sleep(600);
    expect(received).toEqual([]);
    expect(hold.readers).toEqual([{ quits: 1, reads: 0 }]);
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

  it.each([
    { grouped: true, label: 'grouped' },
    { grouped: false, label: 'fan-out' },
  ])(
    'unsubscribe returns at once and cancels a $label subscribe still waiting on Valkey (#33468)',
    async ({ grouped }) => {
      const hold = holdCall('writer', 'connect');
      const { ps, keyPrefix } = createPubSub();
      const topic = `t-${randomUUID()}`;
      const cb = vi.fn();

      const subscribing = ps.subscribe(topic, cb, grouped ? { group: 'workers' } : undefined);
      await hold.reached;
      await ps.unsubscribe(topic, cb);
      hold.release();
      await subscribing;

      expect(hold.readers).toEqual([]);
      expect(await groupNames(`${keyPrefix}:${topic}`)).toEqual([]);
    },
  );

  it('lets a fresh subscribe set up after an earlier one was cancelled (#33468)', async () => {
    const hold = holdCall('writer', 'connect');
    const { ps } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const cb = vi.fn();

    const first = ps.subscribe(topic, cb);
    await hold.reached;
    await ps.unsubscribe(topic, cb);
    const second = ps.subscribe(topic, cb);
    hold.release();
    await Promise.all([first, second]);

    expect(hold.readers).toHaveLength(1);
    await ps.publish(topic, makeEvent());
    await expect.poll(() => cb.mock.calls.length).toBe(1);
  });

  it('opens no reader and destroys the private group when cancelled during group creation (#33468)', async () => {
    const hold = holdCall('writer', 'xGroupCreate', 'reply');
    // Without a TTL the group is created by a lone XGROUP CREATE, not in MULTI.
    const { ps, keyPrefix } = createPubSub({ streamIdleTtlMs: 0 });
    const topic = `t-${randomUUID()}`;
    const cb = vi.fn();

    const subscribing = ps.subscribe(topic, cb);
    await hold.reached;
    expect(await groupNames(`${keyPrefix}:${topic}`)).toHaveLength(1);
    await ps.unsubscribe(topic, cb);
    hold.release();
    await expect(subscribing).resolves.toBeUndefined();

    expect(hold.readers).toEqual([]);
    expect(await groupNames(`${keyPrefix}:${topic}`)).toEqual([]);
  });

  it('close() waits for a cancelled setup to destroy its group before quitting the writer (#33468)', async () => {
    const hold = holdCall('writer', 'xGroupCreate', 'reply');
    const { ps, keyPrefix } = createPubSub({ streamIdleTtlMs: 0 });
    const topic = `t-${randomUUID()}`;
    const cb = vi.fn();

    void ps.subscribe(topic, cb);
    await hold.reached;
    await ps.unsubscribe(topic, cb);
    const closing = ps.close();
    await sleep(100);
    hold.release();
    await closing;

    expect(await groupNames(`${keyPrefix}:${topic}`)).toEqual([]);
  });

  // The failed setup settles before its group is destroyed, so close() has to
  // wait for that second step too.
  it('close() waits for the group cleanup of a cancelled setup whose reader connect failed (#33468)', async () => {
    const hold = holdCall('reader', 'connect');
    const trackClient = hooks.wrap!;
    let writer: ValkeyClientType | undefined;
    hooks.wrap = (client: ValkeyClientType) => {
      if (!writer) {
        writer = client;
        const destroy = client.xGroupDestroy.bind(client);
        client.xGroupDestroy = async (key, group) => {
          await sleep(200);
          return destroy(key, group);
        };
      }
      return trackClient(client);
    };
    const { ps, keyPrefix } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const cb = vi.fn();

    void ps.subscribe(topic, cb);
    await hold.reached;
    await ps.unsubscribe(topic, cb);
    const closing = ps.close();
    await sleep(50);
    hold.fail(new Error('connect refused'));
    await closing;

    expect(await groupNames(`${keyPrefix}:${topic}`)).toEqual([]);
  });

  // unsubscribe used to wait for the setup, so a clearTopic after it always ran
  // last. Deleting the stream first lets a late XGROUP CREATE bring it back.
  it('clearTopic() waits for a cancelled setup so the stream stays deleted (#33468)', async () => {
    const hold = holdCall('writer', 'xGroupCreate');
    const { ps, keyPrefix } = createPubSub({ streamIdleTtlMs: 0 });
    const topic = `t-${randomUUID()}`;
    const cb = vi.fn();

    void ps.subscribe(topic, cb);
    await hold.reached;
    await ps.unsubscribe(topic, cb);
    const clearing = ps.clearTopic(topic);
    await sleep(100);
    hold.release();
    await clearing;
    await sleep(100);

    expect(await admin.command(['EXISTS', `${keyPrefix}:${topic}`])).toBe(0);
  });

  it('hands fan-out setup to a waiting subscriber when the opener is cancelled (#33468)', async () => {
    const hold = holdCall('writer', 'xGroupCreate', 'reply');
    const { ps, keyPrefix } = createPubSub({ streamIdleTtlMs: 0 });
    const topic = `t-${randomUUID()}`;
    const first = vi.fn();
    const second = vi.fn();

    const cancelled = ps.subscribe(topic, first);
    await hold.reached;
    const waiting = ps.subscribe(topic, second);
    await ps.unsubscribe(topic, first);
    hold.release();
    await Promise.all([cancelled, waiting]);

    expect(hold.readers).toHaveLength(1);
    expect(await groupNames(`${keyPrefix}:${topic}`)).toHaveLength(1);
    await ps.publish(topic, makeEvent());
    await expect.poll(() => second.mock.calls.length).toBe(1);
    expect(first).not.toHaveBeenCalled();
  });

  it("leaves a replacement subscription alone when a cancelled attempt's setup finishes late (#33468)", async () => {
    const hold = holdCall('reader', 'connect');
    const { ps } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const cb = vi.fn();

    const late = ps.subscribe(topic, cb, { group: 'workers' });
    await hold.reached;
    await ps.unsubscribe(topic, cb);
    await ps.subscribe(topic, cb, { group: 'workers' });
    hold.release();
    await late;

    expect(hold.readers.map(reader => reader.quits)).toEqual([1, 0]);
    await ps.publish(topic, makeEvent());
    await expect.poll(() => cb.mock.calls.length).toBe(1);
  });

  it('delivers no replayed entry to a fan-out member that unsubscribes mid-join (#33468)', async () => {
    const hold = holdCall('writer', 'xRange', 'reply');
    const { ps } = createPubSub();
    const topic = `t-${randomUUID()}`;
    for (let i = 0; i < 10; i++) await ps.publish(topic, makeEvent());
    const opener = vi.fn();
    await ps.subscribe(topic, opener);
    await expect.poll(() => opener.mock.calls.length).toBe(10);

    // The shared fan-out group has delivered all ten entries, so the joiner replays them.
    const joiner = vi.fn();
    const joining = ps.subscribe(topic, joiner);
    await hold.reached;
    await ps.unsubscribe(topic, joiner);
    hold.release();
    await joining;

    expect(joiner).not.toHaveBeenCalled();
  });

  it('stops the fan-out reader when its last member leaves through a cancelled join (#33468)', async () => {
    const hold = holdCall('writer', 'xInfoGroups');
    const { ps, name, keyPrefix } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const opener = vi.fn();
    await ps.subscribe(topic, opener);

    const joiner = vi.fn();
    const joining = ps.subscribe(topic, joiner);
    await hold.reached;
    await ps.unsubscribe(topic, opener);
    await ps.unsubscribe(topic, joiner);
    hold.release();
    await joining;

    expect(hold.readers[0]!.quits).toBe(1);
    expect(await groupNames(`${keyPrefix}:${topic}`)).toEqual([]);
    expect(await settledConnections(name, 1)).toBe(1);
  });

  it('stops the fan-out reader when its last member leaves and the one joining it fails', async () => {
    const hold = holdCall('writer', 'xInfoGroups');
    const { ps, name, keyPrefix } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const opener = vi.fn();
    await ps.subscribe(topic, opener);

    const joining = ps.subscribe(topic, vi.fn());
    await hold.reached;
    await ps.unsubscribe(topic, opener);
    hold.fail(new Error('connection lost'));
    await expect(joining).rejects.toThrow('connection lost');

    await ps.close();
    expect(hold.readers[0]!.quits).toBe(1);
    expect(await groupNames(`${keyPrefix}:${topic}`)).toEqual([]);
    expect(await settledConnections(name, 0)).toBe(0);
  });

  it('stops handing buffered entries to a joiner that unsubscribes from one (#33468)', async () => {
    // The reply is read before anything is published, so the joiner replays
    // nothing and gets every entry from its buffer.
    const hold = holdCall('writer', 'xInfoGroups', 'reply');
    const { ps } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const opener = vi.fn();
    await ps.subscribe(topic, opener);

    const joiner = vi.fn(async () => {
      await ps.unsubscribe(topic, joiner);
    });
    const joining = ps.subscribe(topic, joiner);
    await hold.reached;
    for (let i = 0; i < 3; i++) await ps.publish(topic, makeEvent());
    await expect.poll(() => opener.mock.calls.length).toBe(3);
    hold.release();
    await joining;
    expect(joiner).toHaveBeenCalledTimes(1);

    // Its unsubscribe really removed it: the next entry reaches only the opener.
    await ps.publish(topic, makeEvent());
    await expect.poll(() => opener.mock.calls.length).toBe(4);
    expect(joiner).toHaveBeenCalledTimes(1);
  });

  it('close() tears down a subscription registered by an in-flight subscribe', async () => {
    const keyPrefix = `unsub-${randomUUID()}`;
    const publisher = createPubSub({ keyPrefix }).ps;
    const hold = holdCall('reader', 'connect');
    const { ps, name } = createPubSub({ keyPrefix });
    const topic = `t-${randomUUID()}`;
    const received: Event[] = [];
    const cb: EventCallback = (event, ack) => {
      received.push(event);
      void ack?.();
    };

    const subscribing = ps.subscribe(topic, cb);
    await hold.reached;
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

  it('resolves subscribe, unsubscribe and close when a cancelled setup fails (#33468)', async () => {
    const hold = holdCall('reader', 'connect');
    const { ps, name, keyPrefix } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const cb = vi.fn();

    const subscribing = ps.subscribe(topic, cb);
    await hold.reached;
    const stopping = ps.unsubscribe(topic, cb);
    const closing = ps.close();
    hold.fail(new Error('connect refused'));

    // The caller already left, so the late setup error is not theirs.
    await expect(subscribing).resolves.toBeUndefined();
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
    const hold = holdCall('reader', 'connect');
    const { ps, name, keyPrefix } = createPubSub();
    const topic = `t-${randomUUID()}`;
    const group = grouped ? `workers-${randomUUID()}` : undefined;
    const received: Event[] = [];
    const cb: EventCallback = (event, ack) => {
      received.push(event);
      void ack?.();
    };

    const subscribes = Promise.all([0, 1, 2].map(() => ps.subscribe(topic, cb, group ? { group } : undefined)));
    await hold.reached;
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
