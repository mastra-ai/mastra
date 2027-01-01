import { randomUUID } from 'node:crypto';
import { StreamsProxy } from '@internal/pubsub-test-utils';
import type { RedisClusterType } from 'redis';
import { expect, it, vi } from 'vitest';
import { REDIS_URL } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

it('closes a reader that connects while the writer quits and never gets its own QUIT answered', async () => {
  const proxy = await StreamsProxy.start(REDIS_URL);
  const held = () => {
    let release!: () => void;
    let reach!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const reached = new Promise<void>(resolve => (reach = resolve));
    return { reached, release, hold: () => (reach(), gate) };
  };
  const readerConnect = held();
  const writerQuit = held();
  const readerQuit = held();
  proxy.intercept = async ([name], { index, commands }) => {
    if (name === 'QUIT') await (index === 0 ? writerQuit : readerQuit).hold();
    else if (index === 1 && commands.length === 1) await readerConnect.hold();
  };
  try {
    const pubsub = new RedisStreamsPubSub({
      url: proxy.url,
      keyPrefix: `close-${randomUUID()}`,
      redisOptions: { socket: { connectTimeout: 20_000 } },
    });
    const subscribing = pubsub.subscribe('topic', () => {});
    await readerConnect.reached;
    const closing = pubsub.close();
    await writerQuit.reached;
    readerConnect.release();
    await readerQuit.reached;
    writerQuit.release();
    await closing;
    await vi.waitFor(() => expect(proxy.connections[1]!.closed).toBe(true), 5_000);
    await subscribing;
  } finally {
    await proxy.close();
  }
}, 20_000);

it('destroys a cluster writer instead of quitting it while a node is reconnecting', async () => {
  // Cluster quit() quits every node client, and node-redis quit() on a node
  // in reconnect backoff never settles.
  const node = { client: { isOpen: true, isReady: true } };
  const cluster = {
    isOpen: false,
    masters: [node],
    replicas: [],
    on: vi.fn(),
    connect: vi.fn(async () => {
      cluster.isOpen = true;
    }),
    quit: vi.fn(() => new Promise<void>(() => {})),
    destroy: vi.fn(),
    eval: vi.fn(async () => 0),
  };
  const pubsub = new RedisStreamsPubSub({ client: cluster as unknown as RedisClusterType });
  await pubsub.publish('workflows', { type: 'x', data: {}, runId: 'r' });

  node.client.isReady = false;
  await pubsub.close();

  expect(cluster.destroy).toHaveBeenCalledTimes(1);
  expect(cluster.quit).not.toHaveBeenCalled();
});
