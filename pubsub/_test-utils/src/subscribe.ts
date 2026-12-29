import type { EventCallback } from '@mastra/core/events';
import { describe, expect, it, vi } from 'vitest';
import type { StreamsConfig, StreamsFixture } from './context';
import { collector, createContext, makeEvent, sleep, waitFor } from './context';
import { hold } from './proxy';
import type { ProxyConnection, StreamsProxy } from './proxy';

const KINDS = [
  { kind: 'grouped', options: { group: 'workers' } },
  { kind: 'fan-out', options: undefined },
] as const;

const writerConnects = (_command: string[], connection: ProxyConnection) => connection.index === 0;
const readerConnects = (_command: string[], connection: ProxyConnection) => connection.index === 1;
const createsGroup = ([name, action]: string[]) => name === 'XGROUP' && action === 'CREATE';
const destroysGroup = ([name, action]: string[]) => name === 'XGROUP' && action === 'DESTROY';
const reads = (connection: ProxyConnection) => connection.commands.some(([name]) => name === 'XREADGROUP');

export function defineSubscribeTests(fixture: StreamsFixture) {
  describe('unsubscribe', () => {
    const ctx = createContext(fixture);

    /** A pubsub behind a proxy whose client waits out a held command. */
    async function behindProxy(config: StreamsConfig = {}) {
      const proxy = await ctx.proxy();
      return { proxy, pubsub: ctx.create({ url: proxy.url, requestTimeoutMs: 10_000, ...config }) };
    }

    it('does nothing for a callback that never subscribed', async () => {
      await expect(ctx.create().unsubscribe('topic', () => {})).resolves.toBeUndefined();
    });

    // The reader sits in a blocking read, which used to finish before the connection could close (#30635).
    it.each(KINDS)('does not wait out blockMs for an idle $kind subscription', async ({ options }) => {
      const pubsub = ctx.create({ blockMs: 1_000 });
      const cb = vi.fn();
      await pubsub.subscribe('topic', cb, options);
      await sleep(150);
      const startedAt = Date.now();
      await pubsub.unsubscribe('topic', cb);
      expect(Date.now() - startedAt).toBeLessThan(400);
    });

    // Entries a read returned belong to this consumer. Dropping them left them
    // to a reclaim, and a fan-out subscriber never got them.
    it.each([
      { ...KINDS[0], acks: true },
      { ...KINDS[0], acks: false },
      { ...KINDS[1], acks: true },
    ])('delivers a $kind batch that was already read (acks: $acks)', async ({ options, acks }) => {
      const pubsub = ctx.create();
      for (let i = 0; i < 10; i++) await pubsub.publish('topic', makeEvent({ runId: String(i) }));
      const delivered: string[] = [];
      let stopping: Promise<void> | undefined;
      const cb: EventCallback = (event, ack) => {
        delivered.push(event.runId);
        if (acks) void ack?.();
        stopping ??= pubsub.unsubscribe('topic', cb);
      };
      await pubsub.subscribe('topic', cb, options);
      await waitFor(() => stopping !== undefined);
      await stopping;
      expect(delivered).toEqual(Array.from({ length: 10 }, (_, i) => String(i)));
      if (options) await waitFor(async () => (await ctx.pending('topic', 'workers')).length === (acks ? 0 : 10));
    });

    // A claim that reached the server already moved the entries here.
    it.each(['before the claim is answered', 'from the first claimed entry'])(
      'delivers claimed entries when it runs %s',
      async when => {
        const dead = ctx.create({ reclaimIntervalMs: 0 });
        let read = 0;
        await dead.subscribe('topic', () => void read++, { group: 'workers' });
        for (let i = 0; i < 5; i++) await dead.publish('topic', makeEvent());
        await waitFor(() => read === 5);
        await dead.close();
        await waitFor(async () => (await ctx.pending('topic', 'workers')).every(entry => entry.idleMs > 200));

        const { proxy, pubsub } = await behindProxy({ reclaimIdleMs: 200, reclaimIntervalMs: 50 });
        const claim = hold(proxy, ([name, script]) => name === 'EVAL' && script!.includes('XCLAIM'), 'reply');
        let delivered = 0;
        let stopping: Promise<void> | undefined;
        const cb: EventCallback = () => {
          delivered++;
          stopping ??= pubsub.unsubscribe('topic', cb);
        };
        await pubsub.subscribe('topic', cb, { group: 'workers' });
        await claim.reached;
        if (when.startsWith('before')) stopping = pubsub.unsubscribe('topic', cb);
        await sleep(100);
        claim.release();
        await waitFor(() => stopping !== undefined);
        await stopping;
        expect(delivered).toBe(5);
      },
    );

    describe('while the server is unreachable', () => {
      it.each(['every connection', 'only the writer'])('returns with %s down', async down => {
        const { proxy, pubsub } = await behindProxy({ blockMs: 1_000, requestTimeoutMs: undefined });
        const cb = vi.fn();
        await pubsub.subscribe('topic', cb, { group: 'workers' });
        await sleep(150);
        expect(proxy.connections).toHaveLength(2);
        void proxy.refuseNew();
        if (down === 'only the writer') proxy.connections[0]!.destroy();
        else proxy.sever();
        await sleep(50);

        const startedAt = Date.now();
        await pubsub.unsubscribe('topic', cb);
        // At most the rest of the block, never the length of the outage.
        expect(Date.now() - startedAt).toBeLessThan(1_500);
      });
    });

    describe('while subscribe is still setting up (#33468)', () => {
      it.each(KINDS)('cancels a $kind subscribe still waiting for the server', async ({ options }) => {
        const { proxy, pubsub } = await behindProxy();
        const connecting = hold(proxy, writerConnects);
        const cb = vi.fn();
        const subscribing = pubsub.subscribe('topic', cb, options);
        await connecting.reached;
        await pubsub.unsubscribe('topic', cb);
        connecting.release();
        await subscribing;
        expect(proxy.connections).toHaveLength(1);
        expect(await ctx.groups('topic')).toEqual([]);
      });

      it.each(KINDS)('closes the reader of a $kind subscribe that was already opening', async ({ options }) => {
        const { proxy, pubsub } = await behindProxy();
        const opening = hold(proxy, readerConnects);
        const received = collector();
        const subscribing = pubsub.subscribe('topic', received.cb, options);
        await opening.reached;
        await pubsub.unsubscribe('topic', received.cb);
        opening.release();
        await subscribing;

        await pubsub.publish('topic', makeEvent());
        await sleep(300);
        expect(received.events).toEqual([]);
        expect(proxy.connections).toHaveLength(2);
        expect(reads(proxy.connections[1]!)).toBe(false);
        await waitFor(() => proxy.connections[1]!.closed);
        // A named group is the caller's and stays.
        expect(await ctx.groups('topic')).toEqual(options ? ['workers'] : []);
      });

      it('opens no reader and removes the private group when it was being created', async () => {
        const { proxy, pubsub } = await behindProxy();
        const creating = hold(proxy, createsGroup, 'reply');
        const cb = vi.fn();
        const subscribing = pubsub.subscribe('topic', cb);
        await creating.reached;
        await waitFor(async () => (await ctx.groups('topic')).length === 1);
        await pubsub.unsubscribe('topic', cb);
        creating.release();
        await expect(subscribing).resolves.toBeUndefined();
        expect(proxy.connections).toHaveLength(1);
        expect(await ctx.groups('topic')).toEqual([]);
      });

      it('leaves no stream behind when clearTopic follows', async () => {
        const { proxy, pubsub } = await behindProxy();
        const creating = hold(proxy, createsGroup);
        const cb = vi.fn();
        const subscribing = pubsub.subscribe('topic', cb);
        await creating.reached;
        await pubsub.unsubscribe('topic', cb);
        const clearing = pubsub.clearTopic('topic');
        await sleep(100);
        creating.release();
        await Promise.all([subscribing, clearing]);
        expect(await ctx.command('EXISTS', ctx.key('topic'))).toBe(0);
      });

      it('lets the same callback subscribe again', async () => {
        const { proxy, pubsub } = await behindProxy();
        const connecting = hold(proxy, writerConnects);
        const received = collector();
        const first = pubsub.subscribe('topic', received.cb);
        await connecting.reached;
        await pubsub.unsubscribe('topic', received.cb);
        const second = pubsub.subscribe('topic', received.cb);
        connecting.release();
        await Promise.all([first, second]);
        expect(proxy.connections).toHaveLength(2);
        await pubsub.publish('topic', makeEvent());
        await waitFor(() => received.events.length === 1);
      });

      it('leaves that new subscription alone when the cancelled setup finishes late', async () => {
        const { proxy, pubsub } = await behindProxy();
        const opening = hold(proxy, readerConnects);
        const received = collector();
        const late = pubsub.subscribe('topic', received.cb, { group: 'workers' });
        await opening.reached;
        await pubsub.unsubscribe('topic', received.cb);
        await pubsub.subscribe('topic', received.cb, { group: 'workers' });
        opening.release();
        await late;
        await waitFor(() => proxy.connections[1]!.closed);
        expect(proxy.connections[2]!.closed).toBe(false);
        await pubsub.publish('topic', makeEvent());
        await waitFor(() => received.events.length === 1);
      });

      it('hands the setup to another subscriber that was waiting for it', async () => {
        const { proxy, pubsub } = await behindProxy();
        const creating = hold(proxy, createsGroup, 'reply');
        const [leaving, waiting] = [collector(), collector()];
        const cancelled = pubsub.subscribe('topic', leaving.cb);
        await creating.reached;
        const subscribing = pubsub.subscribe('topic', waiting.cb);
        await pubsub.unsubscribe('topic', leaving.cb);
        creating.release();
        await Promise.all([cancelled, subscribing]);
        expect(proxy.connections).toHaveLength(2);
        expect(await ctx.groups('topic')).toHaveLength(1);
        await pubsub.publish('topic', makeEvent());
        await waitFor(() => waiting.events.length === 1);
        expect(leaving.events).toEqual([]);
      });

      it('replays nothing to a subscriber that leaves while joining a shared reader', async () => {
        const { proxy, pubsub } = await behindProxy();
        const [opener, joiner] = [collector(), collector()];
        await pubsub.subscribe('topic', opener.cb);
        for (let i = 0; i < 10; i++) await pubsub.publish('topic', makeEvent());
        await waitFor(() => opener.events.length === 10);
        const replaying = hold(proxy, ([name]) => name === 'XRANGE', 'reply');
        const joining = pubsub.subscribe('topic', joiner.cb);
        await replaying.reached;
        await pubsub.unsubscribe('topic', joiner.cb);
        replaying.release();
        await joining;
        expect(joiner.events).toEqual([]);
      });

      it('stops the shared reader when its last subscriber leaves while joining', async () => {
        const { proxy, pubsub } = await behindProxy();
        const [opener, joiner] = [collector(), collector()];
        await pubsub.subscribe('topic', opener.cb);
        const joinStarts = hold(proxy, ([name]) => name === 'XINFO');
        const joining = pubsub.subscribe('topic', joiner.cb);
        await joinStarts.reached;
        await pubsub.unsubscribe('topic', opener.cb);
        await pubsub.unsubscribe('topic', joiner.cb);
        joinStarts.release();
        await joining;
        expect(await ctx.groups('topic')).toEqual([]);
        await waitFor(() => proxy.connections[1]!.closed);
      });

      it('stops the shared reader when its last subscriber leaves and the one joining it fails', async () => {
        const { proxy, pubsub } = await behindProxy();
        const opener = collector();
        await pubsub.subscribe('topic', opener.cb);
        let release!: () => void;
        const gate = new Promise<void>(resolve => (release = resolve));
        const reached = new Promise<void>(resolve => {
          proxy.intercept = async ([name]) => {
            if (name !== 'XINFO') return;
            proxy.intercept = undefined;
            resolve();
            await gate;
            return { reply: `redis.error_reply('ERR join failed')` };
          };
        });
        const joining = pubsub.subscribe('topic', () => {});
        await reached;
        await pubsub.unsubscribe('topic', opener.cb);
        release();
        await expect(joining).rejects.toThrow('join failed');

        await pubsub.close();
        expect(await ctx.groups('topic')).toEqual([]);
        await waitFor(() => proxy.connections[1]!.closed);
      });

      it('stops handing buffered entries to a joining subscriber that leaves on the first', async () => {
        const { proxy, pubsub } = await behindProxy();
        const opener = collector();
        await pubsub.subscribe('topic', opener.cb);
        // Answered before anything is published, so the joiner gets every entry from its buffer.
        const joinStarts = hold(proxy, ([name]) => name === 'XINFO', 'reply');
        const joiner = vi.fn(async () => pubsub.unsubscribe('topic', joiner));
        const joining = pubsub.subscribe('topic', joiner);
        await joinStarts.reached;
        const publisher = ctx.create();
        for (let i = 0; i < 3; i++) await publisher.publish('topic', makeEvent());
        await waitFor(() => opener.events.length === 3);
        joinStarts.release();
        await joining;
        expect(joiner).toHaveBeenCalledTimes(1);

        await publisher.publish('topic', makeEvent());
        await waitFor(() => opener.events.length === 4);
        expect(joiner).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('subscribe', () => {
    const ctx = createContext(fixture);

    it.each(KINDS)('opens one reader for concurrent $kind subscribes of one callback', async ({ options }) => {
      const proxy = await ctx.proxy();
      const pubsub = ctx.create({ url: proxy.url });
      const received = collector();
      await Promise.all([0, 1, 2].map(() => pubsub.subscribe('topic', received.cb, options)));
      expect(proxy.connections).toHaveLength(2);
      expect(await ctx.groups('topic')).toHaveLength(1);
      await pubsub.publish('topic', makeEvent());
      await waitFor(() => received.events.length === 1);
      await sleep(200);
      expect(received.events).toHaveLength(1);
    });

    // A rejected connect that was kept failed every later call too.
    it('works once the server is reachable, after a first connect that failed', async () => {
      const proxy = await ctx.proxy();
      await proxy.stop();
      const pubsub = ctx.create({ url: proxy.url, connectTimeoutMs: 500 });
      await expect(pubsub.publish('topic', makeEvent({ runId: 'unreachable' }))).rejects.toThrow();
      await proxy.start();
      const received = collector();
      await pubsub.subscribe('topic', received.cb);
      await pubsub.publish('topic', makeEvent({ runId: 'recovered' }));
      await waitFor(() => received.events.length === 1);
      expect(received.runIds()).toEqual(['recovered']);
    });

    // The group exists before its reader connects, so nothing else would remove it.
    describe.each(['topic', 'workflows'])('to %s without a group when its reader cannot connect', topic => {
      async function readerRefused(proxy: StreamsProxy) {
        const pubsub = ctx.create({ url: proxy.url, connectTimeoutMs: 500 });
        await pubsub.publish(topic, makeEvent());
        // Destroying the group is slow, so a close() that does not wait for it cuts it off.
        proxy.intercept = async ([name, detail]) => {
          if (destroysGroup([name!, detail!]) || (name === 'EVAL' && detail!.includes('"DESTROY"'))) await sleep(150);
        };
        void proxy.refuseNew();
        return pubsub;
      }

      it('rejects and leaves no group', async () => {
        const pubsub = await readerRefused(await ctx.proxy());
        await expect(pubsub.subscribe(topic, () => {})).rejects.toThrow();
        await waitFor(async () => (await ctx.groups(topic)).length === 0);
      });

      it('leaves no group when close() follows at once', async () => {
        const pubsub = await readerRefused(await ctx.proxy());
        const rejected = expect(pubsub.subscribe(topic, () => {})).rejects.toThrow();
        await pubsub.close();
        await rejected;
        expect(await ctx.groups(topic)).toEqual([]);
      });
    });
  });

  describe('close', () => {
    const ctx = createContext(fixture);

    it('is idempotent and refuses later publishes and subscribes', async () => {
      const pubsub = ctx.create();
      await pubsub.publish('topic', makeEvent());
      await pubsub.close();
      await expect(pubsub.close()).resolves.toBeUndefined();
      await expect(pubsub.publish('topic', makeEvent())).rejects.toThrow(/cannot publish on closed client/);
      await expect(pubsub.subscribe('topic', () => {})).rejects.toThrow(/cannot subscribe on closed client/);
      expect(await ctx.length('topic')).toBe(1);
    });

    // The terminal event of a workflow is often the last publish before shutdown (#22863).
    it('waits for a publish that is still connecting', async () => {
      const proxy = await ctx.proxy();
      const connecting = hold(proxy, writerConnects);
      const pubsub = ctx.create({ url: proxy.url });
      const publishing = pubsub.publish('topic', makeEvent());
      await connecting.reached;
      let closed = false;
      const closing = pubsub.close().then(() => (closed = true));
      await sleep(100);
      expect(closed).toBe(false);
      connecting.release();
      await expect(publishing).resolves.toBeUndefined();
      await closing;
      expect(await ctx.length('topic')).toBe(1);
    });

    it('tears down a subscription whose subscribe was still in flight', async () => {
      const proxy = await ctx.proxy();
      const opening = hold(proxy, readerConnects);
      const pubsub = ctx.create({ url: proxy.url });
      const received = collector();
      const subscribing = pubsub.subscribe('topic', received.cb);
      await opening.reached;
      const closing = pubsub.close();
      opening.release();
      await Promise.all([subscribing, closing]);
      await ctx.create().publish('topic', makeEvent());
      await sleep(300);
      expect(received.events).toEqual([]);
      expect(await ctx.groups('topic')).toEqual([]);
      await waitFor(() => proxy.connections.every(connection => connection.closed));
    });

    // The evented engine does not await its last unsubscribe. A group left
    // behind keeps handled entries from being deleted.
    it('waits for an unsubscribe that is still tearing down', async () => {
      const pubsub = ctx.create({ blockMs: 1_000 });
      const cb = vi.fn();
      await pubsub.subscribe('topic', cb);
      void pubsub.unsubscribe('topic', cb);
      await pubsub.close();
      expect(await ctx.groups('topic')).toEqual([]);
    });

    it('waits for a cancelled subscribe to remove its group (#33468)', async () => {
      const proxy = await ctx.proxy();
      const creating = hold(proxy, createsGroup, 'reply');
      const pubsub = ctx.create({ url: proxy.url, requestTimeoutMs: 10_000 });
      const cb = vi.fn();
      void pubsub.subscribe('topic', cb);
      await creating.reached;
      await pubsub.unsubscribe('topic', cb);
      const closing = pubsub.close();
      await sleep(100);
      creating.release();
      await closing;
      expect(await ctx.groups('topic')).toEqual([]);
    });

    // The failed setup settles before its group is destroyed, so close() has to wait for that step too.
    it('waits for that also when the reader of the cancelled subscribe failed to connect (#33468)', async () => {
      const proxy = await ctx.proxy();
      const pubsub = ctx.create({ url: proxy.url, connectTimeoutMs: 500 });
      const opening = hold(proxy, readerConnects);
      const holdReader = proxy.intercept!;
      proxy.intercept = async (command, connection) => {
        if (destroysGroup(command)) await sleep(200);
        return holdReader(command, connection);
      };
      const cb = vi.fn();
      const subscribing = pubsub.subscribe('topic', cb);
      await opening.reached;
      await pubsub.unsubscribe('topic', cb);
      const closing = pubsub.close();
      void proxy.refuseNew();
      proxy.connections[1]!.destroy();
      // The caller already left, so the late error is not theirs.
      await expect(subscribing).resolves.toBeUndefined();
      await closing;
      expect(await ctx.groups('topic')).toEqual([]);
    });

    it.each([
      { step: 'connecting the writer', matches: writerConnects },
      { step: 'creating its group', matches: createsGroup },
      { step: 'connecting its reader', matches: readerConnects },
    ])('returns within seconds while a subscribe hangs $step, which then starts nothing', async ({ matches }) => {
      const proxy = await ctx.proxy();
      const pubsub = ctx.create({ url: proxy.url, connectTimeoutMs: 20_000, requestTimeoutMs: 20_000 });
      const hanging = hold(proxy, matches);
      const subscribing = pubsub.subscribe('topic', () => {});
      await hanging.reached;

      const startedAt = Date.now();
      await pubsub.close();
      expect(Date.now() - startedAt).toBeLessThan(6_000);
      hanging.release();
      await subscribing;
      await waitFor(() => proxy.connections.every(connection => connection.closed));
      expect(proxy.connections.some(reads)).toBe(false);
    });

    it('returns within seconds when the server goes silent, also with a long request timeout', async () => {
      const proxy = await ctx.proxy();
      const pubsub = ctx.create({ url: proxy.url, requestTimeoutMs: 20_000 });
      await pubsub.subscribe('grouped', () => {}, { group: 'workers' });
      await pubsub.subscribe('fan-out', () => {});
      proxy.intercept = () => new Promise(() => {});
      await sleep(200);
      const startedAt = Date.now();
      await pubsub.close();
      expect(Date.now() - startedAt).toBeLessThan(6_000);
    });

    it('returns while the writer is disconnected and nothing is pending', async () => {
      const proxy = await ctx.proxy();
      const pubsub = ctx.create({ url: proxy.url });
      await pubsub.publish('topic', makeEvent());
      await proxy.stop();
      await sleep(300);
      const startedAt = Date.now();
      await pubsub.close();
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    });

    it('returns within seconds during an outage with subscriptions open', async () => {
      const proxy = await ctx.proxy();
      const pubsub = ctx.create({ url: proxy.url, reclaimIntervalMs: 100 });
      await pubsub.subscribe('grouped', () => {}, { group: 'workers' });
      await pubsub.subscribe('fan-out', () => {});
      await proxy.stop();
      await sleep(100);
      const closing = pubsub.close().then(() => 'closed');
      try {
        expect(await Promise.race([closing, sleep(3_000)])).toBe('closed');
      } finally {
        await proxy.start();
        await closing;
      }
    });

    it('removes its group when the server is back a second later', async () => {
      const proxy = await ctx.proxy();
      const pubsub = ctx.create({ url: proxy.url });
      await pubsub.subscribe('topic', () => {});
      expect(await ctx.groups('topic')).toHaveLength(1);
      await proxy.stop();
      await sleep(100);
      const closing = pubsub.close();
      await sleep(1_000);
      await proxy.start();
      await closing;
      expect(await ctx.groups('topic')).toEqual([]);
    });
  });
}
