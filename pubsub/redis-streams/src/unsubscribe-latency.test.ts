import { randomUUID } from 'node:crypto';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Event, EventCallback } from '@mastra/core/events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REDIS_URL } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

function makeEvent(overrides: Partial<Omit<Event, 'id' | 'createdAt'>> = {}): Omit<Event, 'id' | 'createdAt'> {
  return { type: 'test', data: {}, runId: 'run-1', ...overrides };
}

/**
 * An idle subscription's reader sits in a blocking XREADGROUP until a message
 * arrives. Unsubscribing used to close that connection with a graceful quit()
 * that could not complete until the block returned, so stop cost up to blockMs
 * per subscription (#30635). These tests pin the fixed behaviour against real
 * Redis: stop must not wait out the block, and must still drain a batch the
 * reader had already acquired.
 */
describe('redis-streams unsubscribe latency', () => {
  let pubsubs: RedisStreamsPubSub[] = [];

  function createPubSub(config: ConstructorParameters<typeof RedisStreamsPubSub>[0] = {}): RedisStreamsPubSub {
    const ps = new RedisStreamsPubSub({ url: REDIS_URL, blockMs: 1000, ...config });
    pubsubs.push(ps);
    return ps;
  }

  afterEach(async () => {
    await Promise.allSettled(pubsubs.map(ps => ps.close()));
    pubsubs = [];
  });

  it.each([true, false])('releases an idle subscription without waiting out blockMs (grouped=%s)', async grouped => {
    const ps = createPubSub({ reclaimIntervalMs: 0 });
    const topic = `latency-${randomUUID()}`;
    const cb = vi.fn();

    await ps.subscribe(topic, cb, grouped ? { group: 'workers' } : undefined);
    // Give the reader time to park in its blocking XREADGROUP, leaving ~850ms of
    // the 1000ms block outstanding.
    await new Promise(resolve => setTimeout(resolve, 150));

    const start = Date.now();
    await ps.unsubscribe(topic, cb);
    const elapsed = Date.now() - start;

    // ~850ms before the fix, single digits after; 400ms is far from both.
    expect(elapsed).toBeLessThan(400);
  });

  it('still delivers a batch that was already acquired when stop ran', async () => {
    const ps = createPubSub({ reclaimIntervalMs: 0 });
    const topic = `latency-drain-${randomUUID()}`;
    for (let i = 0; i < 10; i++) await ps.publish(topic, makeEvent({ runId: String(i) }));

    const delivered: string[] = [];
    let stop: Promise<void> | undefined;
    const cb: EventCallback = event => {
      delivered.push(event.runId);
      // Stop from inside the first delivery: the remaining nine entries belong
      // to a read that was already issued, so they must still be dispatched.
      if (delivered.length === 1) stop = ps.unsubscribe(topic, cb);
    };

    await ps.subscribe(topic, cb, { group: 'workers' });
    await expect.poll(() => stop !== undefined).toBe(true);
    await stop;

    expect(delivered).toEqual(Array.from({ length: 10 }, (_, i) => String(i)));
  });

  /**
   * A TCP proxy in front of the test Redis, so a test can cut connections the
   * way a network outage would. Connections are recorded in the order the
   * pubsub opens them. With `refuse` set, a reconnect is accepted but never
   * answered, like an unreachable host: node-redis then holds the client in
   * its reconnecting state and queues new commands instead of failing them.
   */
  async function startProxy() {
    const target = new URL(REDIS_URL);
    const connections: net.Socket[] = [];
    const sockets = new Set<net.Socket>();
    const state = { refuse: false };
    const server = net.createServer(client => {
      if (state.refuse) {
        sockets.add(client);
        return;
      }
      const upstream = net.connect(Number(target.port || 6379), target.hostname);
      sockets.add(client).add(upstream);
      connections.push(client);
      client.pipe(upstream).pipe(client);
      const close = () => {
        client.destroy();
        upstream.destroy();
      };
      client.on('error', close).on('close', close);
      upstream.on('error', close).on('close', close);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
      url: `redis://127.0.0.1:${port}`,
      connections,
      state,
      async close() {
        state.refuse = true;
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => server.close(resolve));
      },
    };
  }

  // #30708 sent CLIENT UNBLOCK on a reconnecting writer, where node-redis queues
  // it until the writer is back; unsubscribe then hung for the whole outage.
  describe('during an outage', () => {
    let proxy: Awaited<ReturnType<typeof startProxy>> | undefined;

    afterEach(async () => {
      await proxy?.close();
      proxy = undefined;
    });

    it('releases a grouped subscription promptly when every connection is down', async () => {
      proxy = await startProxy();
      const ps = createPubSub({ url: proxy.url, reclaimIntervalMs: 0 });
      const topic = `outage-${randomUUID()}`;
      const cb = vi.fn();
      await ps.subscribe(topic, cb, { group: 'workers' });
      await new Promise(resolve => setTimeout(resolve, 150));

      proxy.state.refuse = true;
      for (const socket of proxy.connections) socket.destroy();
      await new Promise(resolve => setTimeout(resolve, 50));

      const start = Date.now();
      await ps.unsubscribe(topic, cb);
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('does not hang a grouped unsubscribe while only the writer is down', async () => {
      proxy = await startProxy();
      const ps = createPubSub({ url: proxy.url, reclaimIntervalMs: 0 });
      const topic = `outage-writer-${randomUUID()}`;
      const cb = vi.fn();
      await ps.subscribe(topic, cb, { group: 'workers' });
      await new Promise(resolve => setTimeout(resolve, 150));

      // The writer connects first (XGROUP CREATE), then the reader.
      expect(proxy.connections).toHaveLength(2);
      proxy.state.refuse = true;
      proxy.connections[0]!.destroy();
      await new Promise(resolve => setTimeout(resolve, 50));

      const start = Date.now();
      await ps.unsubscribe(topic, cb);
      // With no writer to unblock it, stop waits out the rest of the 1000ms
      // block at most, as before the unblock existed; it must not wait for the
      // writer to come back.
      expect(Date.now() - start).toBeLessThan(1500);
      await expect.poll(() => proxy!.connections[1]!.destroyed).toBe(true);
    });
  });
});
