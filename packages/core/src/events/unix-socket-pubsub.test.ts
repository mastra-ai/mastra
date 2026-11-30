import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { encode } from './codec';
import { PublisherQueueLimitError } from './publisher-queue-limit-error';
import type { Event } from './types';
import { UnixSocketPubSub } from './unix-socket-pubsub';

function makeEvent(overrides: Partial<Omit<Event, 'id' | 'createdAt'>> = {}): Omit<Event, 'id' | 'createdAt'> {
  return {
    type: 'test',
    data: {},
    runId: 'run-1',
    ...overrides,
  };
}

async function waitFor(assertion: () => void, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

describe('UnixSocketPubSub', () => {
  const pubsubs: UnixSocketPubSub[] = [];
  let tempDir: string | undefined;

  async function socketPath(name = 'events.sock') {
    tempDir ??= await mkdtemp(join(tmpdir(), 'mastra-uds-pubsub-'));
    return join(tempDir, name);
  }

  afterEach(async () => {
    await Promise.allSettled(pubsubs.splice(0).map(pubsub => pubsub.close()));
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it('rejects an oversized publisher frame rather than buffering it against a paused broker', async () => {
    const path = await socketPath();
    const connections: net.Socket[] = [];
    const server = net.createServer(socket => {
      connections.push(socket);
      socket.pause();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, resolve);
    });
    try {
      const client = new UnixSocketPubSub(path, { maxPublisherQueuedBytes: 64 * 1024 });
      pubsubs.push(client);
      await expect(client.publish('topic-a', makeEvent({ data: { payload: 'x'.repeat(128 * 1024) } }))).rejects.toThrow(
        /publisher.*(limit|cap|large)/i,
      );
    } finally {
      await Promise.allSettled(pubsubs.splice(0).map(pubsub => pubsub.close()));
      connections.forEach(socket => socket.destroy());
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('rejects an oversized membership frame while the broker is not reading', async () => {
    const path = await socketPath();
    const connections: net.Socket[] = [];
    const server = net.createServer(socket => {
      connections.push(socket);
      socket.pause();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, resolve);
    });
    try {
      const client = new UnixSocketPubSub(path, { maxPublisherQueuedBytes: 64 * 1024 });
      pubsubs.push(client);
      await expect(client.subscribe('topic-' + 'x'.repeat(128 * 1024), () => {})).rejects.toThrow(
        /publisher queue limit exceeded/,
      );
    } finally {
      await Promise.allSettled(pubsubs.splice(0).map(pubsub => pubsub.close()));
      connections.forEach(socket => socket.destroy());
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('caps concurrent publisher writes while the broker is not reading', async () => {
    const path = await socketPath();
    const connections: net.Socket[] = [];
    const server = net.createServer(socket => {
      connections.push(socket);
      socket.pause();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, resolve);
    });
    try {
      const client = new UnixSocketPubSub(path, { maxPublisherQueuedBytes: 256 * 1024 });
      pubsubs.push(client);
      const results: Array<PromiseSettledResult<void>> = [];
      const writes = Array.from({ length: 48 }, () =>
        client.publish('topic-a', makeEvent({ data: { payload: 'x'.repeat(128 * 1024) } })).then(
          () => results.push({ status: 'fulfilled', value: undefined }),
          reason => results.push({ status: 'rejected', reason }),
        ),
      );
      await waitFor(() => {
        expect(
          results.some(result => result.status === 'rejected' && /publisher queue limit/.test(String(result.reason))),
        ).toBe(true);
      });
      const rejection = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected' &&
          result.reason instanceof PublisherQueueLimitError &&
          !!result.reason.waitForCapacity,
      );
      expect(rejection).toBeDefined();
      const capacity = rejection!.reason.waitForCapacity();
      connections.forEach(socket => socket.resume());
      await capacity;
      await client.publish('topic-a', makeEvent({ type: 'small-notification' }));
      await Promise.all(writes);
      expect(results.some(result => result.status === 'fulfilled')).toBe(true);
      await client.close();
    } finally {
      connections.forEach(socket => socket.destroy());
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('fans out events between instances using the same socket path', async () => {
    const path = await socketPath();
    const first = new UnixSocketPubSub(path);
    const second = new UnixSocketPubSub(path);
    pubsubs.push(first, second);

    const firstCb = vi.fn();
    const secondCb = vi.fn();
    await first.subscribe('topic-a', firstCb);
    await second.subscribe('topic-a', secondCb);

    await first.publish('topic-a', makeEvent({ type: 'hello' }));

    await waitFor(() => {
      expect(firstCb).toHaveBeenCalledTimes(1);
      expect(secondCb).toHaveBeenCalledTimes(1);
    });
    expect(secondCb.mock.calls[0]![0].type).toBe('hello');
  });

  it('round-robins local subscribers in the same group', async () => {
    const path = await socketPath();
    const pubsub = new UnixSocketPubSub(path);
    pubsubs.push(pubsub);

    const firstCb = vi.fn();
    const secondCb = vi.fn();
    await pubsub.subscribe('topic-a', firstCb, { group: 'workers' });
    await pubsub.subscribe('topic-a', secondCb, { group: 'workers' });

    await pubsub.publish('topic-a', makeEvent({ type: 'first' }));
    await pubsub.publish('topic-a', makeEvent({ type: 'second' }));

    expect(firstCb).toHaveBeenCalledTimes(1);
    expect(secondCb).toHaveBeenCalledTimes(1);
  });

  it('treats an empty group name as a group', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const client = new UnixSocketPubSub(path);
    pubsubs.push(broker, client);

    const brokerCb = vi.fn();
    const clientCb = vi.fn();
    await broker.subscribe('topic-a', brokerCb, { group: '' });
    await client.subscribe('topic-a', clientCb, { group: '' });

    for (let index = 0; index < 4; index++) {
      await broker.publish('topic-a', makeEvent({ type: `event-${index}` }));
    }

    await waitFor(() => {
      expect(brokerCb).toHaveBeenCalledTimes(2);
      expect(clientCb).toHaveBeenCalledTimes(2);
    });
  });

  it('resets group rotation after the membership ends', async () => {
    const path = await socketPath();
    const pubsub = new UnixSocketPubSub(path);
    pubsubs.push(pubsub);

    const firstCb = vi.fn();
    const secondCb = vi.fn();
    await pubsub.subscribe('topic-a', firstCb, { group: 'workers' });
    await pubsub.subscribe('topic-a', secondCb, { group: 'workers' });
    await pubsub.publish('topic-a', makeEvent({ type: 'before-reset' }));
    expect(firstCb).toHaveBeenCalledTimes(1);

    await pubsub.unsubscribe('topic-a', firstCb);
    await pubsub.unsubscribe('topic-a', secondCb);

    const nextFirstCb = vi.fn();
    const nextSecondCb = vi.fn();
    await pubsub.subscribe('topic-a', nextFirstCb, { group: 'workers' });
    await pubsub.subscribe('topic-a', nextSecondCb, { group: 'workers' });
    await pubsub.publish('topic-a', makeEvent({ type: 'after-reset' }));

    expect(nextFirstCb).toHaveBeenCalledTimes(1);
    expect(nextSecondCb).not.toHaveBeenCalled();
  });

  it('fans out to ungrouped subscribers and selects one process per group', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const clientA = new UnixSocketPubSub(path);
    const clientB = new UnixSocketPubSub(path);
    pubsubs.push(broker, clientA, clientB);

    const brokerFanout = vi.fn();
    const clientFanout = vi.fn();
    const brokerWorker = vi.fn();
    const clientAWorker = vi.fn();
    const clientBWorker = vi.fn();
    await broker.subscribe('topic-a', brokerFanout);
    await clientA.subscribe('topic-a', clientFanout);
    await broker.subscribe('topic-a', brokerWorker, { group: 'workers' });
    await clientA.subscribe('topic-a', clientAWorker, { group: 'workers' });
    await clientB.subscribe('topic-a', clientBWorker, { group: 'workers' });

    for (let index = 0; index < 6; index++) {
      await broker.publish('topic-a', makeEvent({ type: `event-${index}` }));
    }

    await waitFor(() => {
      expect(brokerFanout).toHaveBeenCalledTimes(6);
      expect(clientFanout).toHaveBeenCalledTimes(6);
      expect(brokerWorker).toHaveBeenCalledTimes(2);
      expect(clientAWorker).toHaveBeenCalledTimes(2);
      expect(clientBWorker).toHaveBeenCalledTimes(2);
    });
  });

  it('delivers once to each independent group on a topic', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const client = new UnixSocketPubSub(path);
    pubsubs.push(broker, client);

    const workers = vi.fn();
    const auditors = vi.fn();
    await broker.subscribe('topic-a', workers, { group: 'workers' });
    await client.subscribe('topic-a', auditors, { group: 'auditors' });

    await broker.publish('topic-a', makeEvent({ type: 'grouped' }));

    await waitFor(() => {
      expect(workers).toHaveBeenCalledTimes(1);
      expect(auditors).toHaveBeenCalledTimes(1);
    });
  });

  it('removes a remote group membership only after its last local subscriber unsubscribes', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const client = new UnixSocketPubSub(path);
    pubsubs.push(broker, client);

    const first = vi.fn();
    const second = vi.fn();
    await broker.publish('bootstrap', makeEvent());
    expect(broker.isBroker).toBe(true);

    await client.subscribe('topic-a', first, { group: 'workers' });
    await client.subscribe('topic-a', second, { group: 'workers' });
    expect(client.isBroker).toBe(false);

    await client.unsubscribe('topic-a', first);

    await broker.publish('topic-a', makeEvent({ type: 'still-subscribed' }));
    await waitFor(() => expect(second).toHaveBeenCalledTimes(1));

    await client.unsubscribe('topic-a', second);
    await broker.publish('topic-a', makeEvent({ type: 'unsubscribed' }));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('keeps local-only subscriptions out of broker deliveries to the same group', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const client = new UnixSocketPubSub(path);
    pubsubs.push(broker, client);
    const local = vi.fn();
    const shared = vi.fn();
    await broker.subscribe('topic-a', local, { group: 'workers', localOnly: true });
    await broker.subscribe('topic-a', shared, { group: 'workers' });

    await client.publish('topic-a', makeEvent({ type: 'broker' }));
    await waitFor(() =>
      expect(shared).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'broker' }),
        expect.anything(),
        expect.anything(),
      ),
    );
    expect(local).not.toHaveBeenCalled();

    await broker.unsubscribe('topic-a', shared);
    await broker.publish('topic-a', makeEvent({ type: 'local' }), { localOnly: true });
    expect(local).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'local' }),
      expect.anything(),
      expect.anything(),
    );
  });

  it.each([undefined, 'workers'])('delivers broker events after a local-only subscription (group: %s)', async group => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const client = new UnixSocketPubSub(path);
    pubsubs.push(broker, client);

    await broker.publish('bootstrap', makeEvent());
    await client.subscribe('bootstrap', vi.fn());
    expect(client.isBroker).toBe(false);

    const local = vi.fn();
    const shared = vi.fn();
    await client.subscribe('topic-a', local, { group, localOnly: true });
    await client.subscribe('topic-a', shared, { group });

    await broker.publish('topic-a', makeEvent({ type: 'broker' }));
    await waitFor(() => expect(shared.mock.calls[0]?.[0]).toMatchObject({ type: 'broker' }));
    expect(local).not.toHaveBeenCalled();
  });

  it('keeps localOnly grouped delivery within the publishing instance', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const client = new UnixSocketPubSub(path);
    pubsubs.push(broker, client);

    const brokerWorker = vi.fn();
    const clientWorker = vi.fn();
    await broker.subscribe('topic-a', brokerWorker, { group: 'workers' });
    await client.subscribe('topic-a', clientWorker, { group: 'workers' });

    await client.publish('topic-a', makeEvent({ type: 'local-grouped' }), { localOnly: true });

    expect(clientWorker).toHaveBeenCalledTimes(1);
    expect(brokerWorker).not.toHaveBeenCalled();
  });

  it('relays client-published events back to the publishing client', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const client = new UnixSocketPubSub(path);
    pubsubs.push(broker, client);

    const brokerCb = vi.fn();
    const clientCb = vi.fn();
    await broker.subscribe('topic-a', brokerCb);
    await client.subscribe('topic-a', clientCb);

    expect(broker.isBroker).toBe(true);
    expect(client.isBroker).toBe(false);

    // Client publishes — broker should relay back to the client
    await client.publish('topic-a', makeEvent({ type: 'from-client' }));

    await waitFor(() => {
      expect(brokerCb).toHaveBeenCalledTimes(1);
      expect(clientCb).toHaveBeenCalledTimes(1);
    });
    expect(brokerCb.mock.calls[0]![0].type).toBe('from-client');
    expect(clientCb.mock.calls[0]![0].type).toBe('from-client');
  });

  it('_localOnly events stay entirely within the publishing instance', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const clientA = new UnixSocketPubSub(path);
    const clientB = new UnixSocketPubSub(path);
    pubsubs.push(broker, clientA, clientB);

    const brokerCb = vi.fn();
    const clientACb = vi.fn();
    const clientBCb = vi.fn();
    await broker.subscribe('topic-a', brokerCb);
    await clientA.subscribe('topic-a', clientACb);
    await clientB.subscribe('topic-a', clientBCb);

    // ClientA publishes a localOnly event — only clientA's own subscribers
    // see it. The broker and clientB are different PubSub instances (even when
    // they share an OS process in this test) and must not receive the event,
    // because crossing the broker would JSON-serialize the payload and strip
    // any live methods (e.g. MastraModelOutput.getFullOutput).
    await clientA.publish('topic-a', makeEvent({ type: 'internal' }), { localOnly: true });

    await waitFor(() => {
      expect(clientACb).toHaveBeenCalledTimes(1);
    });
    // Allow extra time for any unintended relay to broker or clientB
    await new Promise(r => setTimeout(r, 100));
    expect(brokerCb).not.toHaveBeenCalled();
    expect(clientBCb).not.toHaveBeenCalled();
  });

  it('_localOnly events published by the broker only fire the broker subscribers', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const client = new UnixSocketPubSub(path);
    pubsubs.push(broker, client);

    const brokerCb = vi.fn();
    const clientCb = vi.fn();
    await broker.subscribe('topic-a', brokerCb);
    await client.subscribe('topic-a', clientCb);

    // Broker publishes localOnly — only broker's own subscribers fire.
    await broker.publish('topic-a', makeEvent({ type: 'internal' }), { localOnly: true });

    await waitFor(() => {
      expect(brokerCb).toHaveBeenCalledTimes(1);
    });
    await new Promise(r => setTimeout(r, 100));
    expect(clientCb).not.toHaveBeenCalled();
  });

  it('localOnly prevents large payloads from crossing the wire to any other instance', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const clientA = new UnixSocketPubSub(path);
    const clientB = new UnixSocketPubSub(path);
    pubsubs.push(broker, clientA, clientB);

    const brokerCb = vi.fn();
    const clientACb = vi.fn();
    const clientBCb = vi.fn();
    await broker.subscribe('topic-a', brokerCb);
    await clientA.subscribe('topic-a', clientACb);
    await clientB.subscribe('topic-a', clientBCb);

    // Simulate the real problem: a 2 MB cumulative stepResults payload
    const largePayload = 'x'.repeat(2 * 1024 * 1024);

    // With localOnly: only clientA (the publisher) sees it.
    await clientA.publish('topic-a', makeEvent({ type: 'step.end', data: { stepResults: largePayload } }), {
      localOnly: true,
    });

    await waitFor(() => {
      expect(clientACb).toHaveBeenCalledTimes(1);
    });
    await new Promise(r => setTimeout(r, 200));
    expect(brokerCb).not.toHaveBeenCalled();
    expect(clientBCb).not.toHaveBeenCalled();

    // Without localOnly: same large event fans out to broker + both clients
    await clientA.publish('topic-a', makeEvent({ type: 'step.end', data: { stepResults: largePayload } }));

    await waitFor(() => {
      expect(clientBCb).toHaveBeenCalledTimes(1);
    });
    expect(brokerCb).toHaveBeenCalledTimes(1);
    expect(clientACb).toHaveBeenCalledTimes(2);
  });

  it('localOnly preserves non-serializable payload values (live class instances)', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const clientA = new UnixSocketPubSub(path);
    pubsubs.push(broker, clientA);

    const clientACb = vi.fn();
    await clientA.subscribe('topic-a', clientACb);

    // Payload with a live method that JSON.stringify would drop. This is the
    // exact shape `processWorkflowEnd` publishes on `workflows-finish` for the
    // execution-workflow: the run result is a MastraModelOutput instance whose
    // getFullOutput() method must survive delivery.
    class LiveResult {
      getValue() {
        return 'still alive';
      }
    }
    const liveResult = new LiveResult();

    await clientA.publish('topic-a', makeEvent({ type: 'workflow.end', data: { result: liveResult } as any }), {
      localOnly: true,
    });

    await waitFor(() => {
      expect(clientACb).toHaveBeenCalledTimes(1);
    });
    const delivered = clientACb.mock.calls[0]![0] as Event;
    const deliveredResult = (delivered.data as { result: LiveResult }).result;
    // Must be the same instance with the method intact
    expect(deliveredResult).toBe(liveResult);
    expect(typeof deliveredResult.getValue).toBe('function');
    expect(deliveredResult.getValue()).toBe('still alive');
  });

  it('allows a temporarily backpressured remote client to catch up below the queue cap', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path, { maxRemoteClientQueuedBytes: 1024 * 1024 });
    pubsubs.push(broker);

    const brokerCb = vi.fn();
    await broker.subscribe('topic-a', brokerCb);

    const frames: any[] = [];
    const rawClient = net.createConnection(path);
    rawClient.setEncoding('utf8');
    let buffer = '';
    rawClient.on('data', (chunk: string) => {
      buffer += chunk;
      while (true) {
        const newlineIndex = buffer.indexOf('\n');
        if (newlineIndex === -1) break;
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        if (line.trim()) frames.push(JSON.parse(line));
      }
    });

    const waitForRawFrame = async (predicate: (frame: any) => boolean) => {
      await waitFor(() => {
        expect(frames.some(predicate)).toBe(true);
      });
    };

    try {
      await new Promise<void>((resolve, reject) => {
        rawClient.once('connect', resolve);
        rawClient.once('error', reject);
      });
      await new Promise<void>((resolve, reject) => {
        rawClient.write(`${JSON.stringify({ type: 'subscribe', topic: 'topic-a' })}\n`, (error?: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      });
      await waitForRawFrame(frame => frame.type === 'subscribed' && frame.topic === 'topic-a');
      rawClient.pause();

      const payload = 'x'.repeat(16 * 1024);
      for (let i = 0; i < 4; i++) {
        await broker.publish('topic-a', makeEvent({ type: `recover-${i}`, data: { payload } }));
      }

      expect(broker.remoteClientCount).toBe(1);
      expect(brokerCb).toHaveBeenCalledTimes(4);
      rawClient.resume();

      await waitForRawFrame(frame => frame.type === 'event' && frame.event?.type === 'recover-3');
      expect(broker.remoteClientCount).toBe(1);
    } finally {
      rawClient.destroy();
    }
  });

  it('does not let a backpressured remote client block local or healthy subscribers', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path, { maxRemoteClientQueuedBytes: 256 * 1024 });
    const healthy = new UnixSocketPubSub(path, { maxRemoteClientQueuedBytes: 256 * 1024 });
    pubsubs.push(broker, healthy);

    const brokerCb = vi.fn();
    const healthyCb = vi.fn();
    await broker.subscribe('topic-a', brokerCb);
    await healthy.subscribe('topic-a', healthyCb);

    const stuck = net.createConnection(path);
    try {
      await new Promise<void>((resolve, reject) => {
        stuck.once('connect', resolve);
        stuck.once('error', reject);
      });
      await new Promise<void>((resolve, reject) => {
        stuck.write(`${JSON.stringify({ type: 'subscribe', topic: 'topic-a' })}\n`, (error?: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      });
      stuck.pause();

      await waitFor(() => {
        expect(broker.remoteClientCount).toBe(2);
      });
      await new Promise(resolve => setTimeout(resolve, 0));

      const payload = 'x'.repeat(32 * 1024);
      for (let i = 0; i < 20; i++) {
        const result = await Promise.race([
          broker.publish('topic-a', makeEvent({ type: `large-${i}`, data: { payload } })).then(() => 'published'),
          new Promise(resolve => setTimeout(() => resolve('timeout'), 500)),
        ]);
        expect(result).toBe('published');
        await new Promise(resolve => setTimeout(resolve, 0));
      }

      expect(brokerCb).toHaveBeenCalledTimes(20);
      await waitFor(() => {
        expect(healthyCb.mock.calls.some(call => call[0].type === 'large-19')).toBe(true);
      });
      await waitFor(() => {
        expect(broker.remoteClientCount).toBe(1);
      });
    } finally {
      stuck.destroy();
    }
  });

  it('isolates local subscriber failures from other subscribers', async () => {
    const path = await socketPath();
    const pubsub = new UnixSocketPubSub(path);
    pubsubs.push(pubsub);

    const goodCb = vi.fn();
    await pubsub.subscribe('topic-a', () => {
      throw new Error('subscriber failed');
    });
    await pubsub.subscribe('topic-a', async () => {
      throw new Error('async subscriber failed');
    });
    await pubsub.subscribe('topic-a', goodCb);

    await pubsub.publish('topic-a', makeEvent({ type: 'isolated' }));

    expect(goodCb).toHaveBeenCalledTimes(1);
  });

  describe('membership ack timeout', () => {
    /**
     * Simulates a broker running an older protocol version: it accepts
     * connections and subscribe/unsubscribe frames but never sends
     * `subscribed`/`unsubscribed` acks.
     */
    async function startLegacyBroker(path: string): Promise<{ close: () => Promise<void> }> {
      const sockets = new Set<net.Socket>();
      const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        socket.on('data', () => {}); // swallow frames, never ack
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(path, resolve);
      });
      return {
        close: () => {
          sockets.forEach(socket => socket.destroy());
          return new Promise(resolve => server.close(() => resolve()));
        },
      };
    }

    it('rejects an invalid membershipAckTimeoutMs option', async () => {
      const path = await socketPath();
      for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => new UnixSocketPubSub(path, { membershipAckTimeoutMs: value })).toThrow(
          'membershipAckTimeoutMs must be a positive finite number',
        );
      }
    });

    it('subscribe resolves best-effort when the broker never acks', async () => {
      const path = await socketPath('legacy.sock');
      const legacyBroker = await startLegacyBroker(path);
      try {
        const client = new UnixSocketPubSub(path, { membershipAckTimeoutMs: 100 });
        pubsubs.push(client);
        await expect(
          Promise.race([
            client.subscribe('topic-a', vi.fn()),
            new Promise((_, reject) => setTimeout(() => reject(new Error('subscribe hung past ack timeout')), 2000)),
          ]),
        ).resolves.toBeUndefined();
      } finally {
        await legacyBroker.close();
      }
    });

    it('unsubscribe resolves best-effort when the broker never acks', async () => {
      const path = await socketPath('legacy-unsub.sock');
      const legacyBroker = await startLegacyBroker(path);
      try {
        const client = new UnixSocketPubSub(path, { membershipAckTimeoutMs: 100 });
        pubsubs.push(client);
        const cb = vi.fn();
        await client.subscribe('topic-a', cb);
        await expect(
          Promise.race([
            client.unsubscribe('topic-a', cb),
            new Promise((_, reject) => setTimeout(() => reject(new Error('unsubscribe hung past ack timeout')), 2000)),
          ]),
        ).resolves.toBeUndefined();
      } finally {
        await legacyBroker.close();
      }
    });
  });

  describe('inbound frame size limit', () => {
    const LIMIT = 64 * 1024;

    async function connectRaw(path: string): Promise<{ socket: net.Socket; lines: string[]; closed: Promise<void> }> {
      const socket = net.createConnection(path);
      socket.setEncoding('utf8');
      // Oversized writes race the broker's destroy; ignore EPIPE/ECONNRESET noise.
      socket.on('error', () => {});
      const lines: string[] = [];
      let buffer = '';
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        while (true) {
          const newlineIndex = buffer.indexOf('\n');
          if (newlineIndex === -1) break;
          lines.push(buffer.slice(0, newlineIndex));
          buffer = buffer.slice(newlineIndex + 1);
        }
      });
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      return { socket, lines, closed };
    }

    function write(socket: net.Socket, data: string | Buffer): Promise<void> {
      return new Promise(resolve => socket.write(data, () => resolve()));
    }

    it('rejects an invalid maxInboundFrameBytes option', async () => {
      const path = await socketPath();
      for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => new UnixSocketPubSub(path, { maxInboundFrameBytes: value })).toThrow(
          'maxInboundFrameBytes must be a positive finite number',
        );
      }
    });

    it('destroys a remote client that sends an oversized unterminated frame without affecting others', async () => {
      const path = await socketPath();
      const broker = new UnixSocketPubSub(path, { maxInboundFrameBytes: LIMIT });
      const healthy = new UnixSocketPubSub(path);
      pubsubs.push(broker, healthy);
      await broker.subscribe('topic-a', vi.fn());

      const healthyCb = vi.fn();
      await healthy.subscribe('topic-a', healthyCb);
      expect(broker.remoteClientCount).toBe(1);

      const raw = await connectRaw(path);
      await waitFor(() => expect(broker.remoteClientCount).toBe(2));

      // Never send a newline; the broker must give up once the buffered bytes exceed the cap.
      await write(raw.socket, 'x'.repeat(LIMIT + 1));
      await raw.closed;
      await waitFor(() => expect(broker.remoteClientCount).toBe(1));

      await broker.publish('topic-a', makeEvent({ type: 'still-alive' }));
      await waitFor(() => expect(healthyCb).toHaveBeenCalledTimes(1));
      expect(healthy.isBroker).toBe(false);
    });

    it('destroys a remote client that sends an oversized terminated frame', async () => {
      const path = await socketPath();
      const broker = new UnixSocketPubSub(path, { maxInboundFrameBytes: LIMIT });
      pubsubs.push(broker);

      const brokerCb = vi.fn();
      await broker.subscribe('topic-a', brokerCb);

      const raw = await connectRaw(path);
      await waitFor(() => expect(broker.remoteClientCount).toBe(1));

      const frame = JSON.stringify({
        type: 'publish',
        topic: 'topic-a',
        event: makeEvent({ type: 'too-big', data: { payload: 'x'.repeat(LIMIT) } }),
      });
      await write(raw.socket, `${frame}\n`);
      await raw.closed;
      await waitFor(() => expect(broker.remoteClientCount).toBe(0));
      expect(brokerCb).not.toHaveBeenCalled();
    });

    it('accepts a valid frame delivered in many small chunks below the limit', async () => {
      const path = await socketPath();
      const broker = new UnixSocketPubSub(path, { maxInboundFrameBytes: LIMIT });
      pubsubs.push(broker);
      await broker.subscribe('topic-a', vi.fn());

      const raw = await connectRaw(path);
      try {
        // Include a multi-byte character so a split UTF-8 sequence is exercised.
        const frame = `${JSON.stringify({ type: 'subscribe', topic: 'topic-é' })}\n`;
        const bytes = Buffer.from(frame, 'utf8');
        for (let i = 0; i < bytes.length; i++) {
          await write(raw.socket, bytes.subarray(i, i + 1));
        }
        await waitFor(() => {
          expect(raw.lines.map(line => JSON.parse(line))).toContainEqual({ type: 'subscribed', topic: 'topic-é' });
        });
        expect(broker.remoteClientCount).toBe(1);
      } finally {
        raw.socket.destroy();
      }
    });

    it('keeps memory proportional to payload when a frame arrives in many tiny chunks', async () => {
      const path = await socketPath();
      const limit = 4 * 1024 * 1024;
      const broker = new UnixSocketPubSub(path, { maxInboundFrameBytes: limit });
      pubsubs.push(broker);
      await broker.subscribe('topic-a', vi.fn());

      const raw = await connectRaw(path);
      try {
        // Stay under the byte cap but deliver one byte per socket read. Retaining a Buffer object per
        // read costs a few hundred bytes each, so the old chunk-list parser amplified 256 KiB of
        // payload into ~75 MiB of heap before the byte cap could ever trip.
        const payloadBytes = 256 * 1024;
        const frame = `${JSON.stringify({ type: 'subscribe', topic: 'x'.repeat(payloadBytes) })}\n`;
        const bytes = Buffer.from(frame, 'utf8');
        expect(bytes.length).toBeLessThanOrEqual(limit);

        const heapBefore = process.memoryUsage().heapUsed;
        for (let i = 0; i < bytes.length - 1; i++) {
          // Flush each byte and yield so the broker observes a separate `data` event per byte.
          await write(raw.socket, bytes.subarray(i, i + 1));
          await new Promise(resolve => setImmediate(resolve));
        }
        // With the frame still unterminated, retained memory must stay near the payload size.
        expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(16 * 1024 * 1024);

        await write(raw.socket, bytes.subarray(bytes.length - 1));
        await waitFor(() => {
          expect(raw.lines.map(line => JSON.parse(line).type)).toContain('subscribed');
        });
        expect(broker.remoteClientCount).toBe(1);
      } finally {
        raw.socket.destroy();
      }
    }, 60_000);

    it('drops a broker connection that sends an oversized frame', async () => {
      const path = await socketPath();
      const serverSockets: net.Socket[] = [];
      const server = net.createServer((socket: net.Socket) => {
        serverSockets.push(socket);
        socket.on('error', () => {});
        // Answer the client's subscribe frame with an oversized reply.
        socket.once('data', () => socket.write('x'.repeat(LIMIT + 1)));
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(path, () => resolve());
      });
      const pubsub = new UnixSocketPubSub(path, { maxInboundFrameBytes: LIMIT });
      pubsubs.push(pubsub);

      try {
        await expect(pubsub.subscribe('topic-a', vi.fn())).rejects.toThrow('broker connection closed');
        await waitFor(() => expect(serverSockets[0]?.destroyed).toBe(true));
      } finally {
        for (const socket of serverSockets) socket.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  });

  it('waits for an in-flight broker registration before completing overlapping subscriptions', async () => {
    const path = await socketPath();
    const sockets = new Set<net.Socket>();
    let acknowledgeSubscribe: (() => void) | undefined;
    let subscribeReceivedResolve: (() => void) | undefined;
    const subscribeReceived = new Promise<void>(resolve => {
      subscribeReceivedResolve = resolve;
    });
    const server = net.createServer((socket: net.Socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.setEncoding('utf8');
      let pending = '';
      socket.on('data', (chunk: string) => {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line);
          if (frame.type !== 'subscribe') continue;
          const acknowledge = () => {
            socket.write(`${JSON.stringify({ type: 'subscribed', topic: frame.topic, group: frame.group })}\n`);
          };
          if (frame.topic === 'topic-a') {
            acknowledgeSubscribe = acknowledge;
            subscribeReceivedResolve?.();
          } else {
            acknowledge();
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve());
    });
    const pubsub = new UnixSocketPubSub(path);
    pubsubs.push(pubsub);

    try {
      await pubsub.subscribe('bootstrap', vi.fn());

      let firstCompleted = false;
      const first = pubsub.subscribe('topic-a', vi.fn(), { group: 'workers' }).then(() => {
        firstCompleted = true;
      });
      await subscribeReceived;

      const secondCallback = vi.fn();
      let secondCompleted = false;
      const second = pubsub.subscribe('topic-a', secondCallback, { group: 'workers' }).then(() => {
        secondCompleted = true;
      });
      let duplicateCompleted = false;
      const duplicate = pubsub.subscribe('topic-a', secondCallback, { group: 'workers' }).then(() => {
        duplicateCompleted = true;
      });
      await new Promise(resolve => setImmediate(resolve));

      expect(firstCompleted).toBe(false);
      expect(secondCompleted).toBe(false);
      expect(duplicateCompleted).toBe(false);
      expect(acknowledgeSubscribe).toBeTypeOf('function');
      acknowledgeSubscribe!();
      await Promise.all([first, second, duplicate]);
      expect(firstCompleted).toBe(true);
      expect(secondCompleted).toBe(true);
      expect(duplicateCompleted).toBe(true);
    } finally {
      await pubsub.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('keeps the final callback active until the broker acknowledges unsubscribe', async () => {
    const path = await socketPath();
    const sockets = new Set<net.Socket>();
    let acknowledgeUnsubscribe: (() => void) | undefined;
    let unsubscribeReceivedResolve: (() => void) | undefined;
    const unsubscribeReceived = new Promise<void>(resolve => {
      unsubscribeReceivedResolve = resolve;
    });
    const event = {
      ...makeEvent({ type: 'during-unsubscribe' }),
      id: 'event-1',
      createdAt: new Date(),
      deliveryAttempt: 1,
    };
    const server = net.createServer((socket: net.Socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.setEncoding('utf8');
      let pending = '';
      socket.on('data', (chunk: string) => {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line);
          if (frame.type === 'subscribe') {
            socket.write(`${JSON.stringify({ type: 'subscribed', topic: frame.topic, group: frame.group })}\n`);
          } else if (frame.type === 'unsubscribe') {
            acknowledgeUnsubscribe = () => {
              socket.write(`${JSON.stringify({ type: 'unsubscribed', topic: frame.topic, group: frame.group })}\n`);
            };
            socket.write(
              `${JSON.stringify(encode({ type: 'event', topic: frame.topic, group: frame.group, event }))}\n`,
            );
            unsubscribeReceivedResolve?.();
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve());
    });
    const pubsub = new UnixSocketPubSub(path);
    pubsubs.push(pubsub);
    const cb = vi.fn();

    try {
      await pubsub.subscribe('topic-a', cb, { group: 'workers' });

      let unsubscribeCompleted = false;
      const unsubscribe = pubsub.unsubscribe('topic-a', cb).then(() => {
        unsubscribeCompleted = true;
      });
      await unsubscribeReceived;
      await waitFor(() => expect(cb).toHaveBeenCalledTimes(1));
      expect(unsubscribeCompleted).toBe(false);

      const replacement = vi.fn();
      await pubsub.subscribe('topic-a', replacement, { group: 'workers' });
      expect(acknowledgeUnsubscribe).toBeTypeOf('function');
      acknowledgeUnsubscribe!();
      await unsubscribe;
      expect(unsubscribeCompleted).toBe(true);

      for (const socket of sockets) {
        socket.write(`${JSON.stringify(encode({ type: 'event', topic: 'topic-a', group: 'workers', event }))}\n`);
      }
      await waitFor(() => expect(replacement).toHaveBeenCalledTimes(1));
      expect(cb).toHaveBeenCalledTimes(1);
    } finally {
      await pubsub.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('rejects subscribe when the broker disconnects before acknowledging', async () => {
    const path = await socketPath();
    const server = net.createServer((socket: net.Socket) => {
      socket.once('data', () => socket.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve());
    });
    const pubsub = new UnixSocketPubSub(path);
    pubsubs.push(pubsub);
    const cb = vi.fn();

    try {
      await expect(pubsub.subscribe('topic-a', cb)).rejects.toThrow('broker connection closed');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    await pubsub.publish('topic-a', makeEvent({ type: 'after-failed-subscribe' }));
    expect(cb).not.toHaveBeenCalled();
  });

  describe('broker loss', () => {
    async function startAckingBroker(path: string) {
      const sockets = new Set<net.Socket>();
      const server = net.createServer((socket: net.Socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        socket.setEncoding('utf8');
        let pending = '';
        socket.on('data', (chunk: string) => {
          pending += chunk;
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const frame = JSON.parse(line);
            if (frame.type === 'subscribe' || frame.type === 'unsubscribe') {
              const type = frame.type === 'subscribe' ? 'subscribed' : 'unsubscribed';
              socket.write(`${JSON.stringify({ type, topic: frame.topic, group: frame.group })}\n`);
            }
          }
        });
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(path, () => resolve());
      });
      return {
        dropClients: () => {
          for (const socket of sockets) socket.destroy();
        },
        stop: async () => {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>(resolve => server.close(() => resolve()));
        },
      };
    }

    async function collectUnhandledRejections<T>(run: () => Promise<T>): Promise<{ result: T; unhandled: unknown[] }> {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const result = await run();
        // Give socket error events and orphaned promise rejections time to surface.
        await new Promise(resolve => setTimeout(resolve, 50));
        return { result, unhandled };
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    }

    it('resolves unsubscribe when the broker exits mid-write', async () => {
      const path = await socketPath();
      const broker = await startAckingBroker(path);
      const pubsub = new UnixSocketPubSub(path);
      pubsubs.push(pubsub);
      const cb = vi.fn();
      await pubsub.subscribe('topic-a', cb);

      const { result, unhandled } = await collectUnhandledRejections(async () => {
        await broker.stop();
        return pubsub.unsubscribe('topic-a', cb).then(
          () => 'resolved',
          error => error,
        );
      });

      expect(result).toBe('resolved');
      expect(unhandled).toEqual([]);
    });

    it('resolves unsubscribe and close when close races an unsubscribe after the broker exits', async () => {
      const path = await socketPath();
      const broker = await startAckingBroker(path);
      const pubsub = new UnixSocketPubSub(path);
      pubsubs.push(pubsub);
      const cb = vi.fn();
      await pubsub.subscribe('topic-a', cb);

      const { result, unhandled } = await collectUnhandledRejections(async () => {
        await broker.stop();
        const unsubscribe = pubsub.unsubscribe('topic-a', cb).then(
          () => 'resolved',
          error => error,
        );
        await new Promise(resolve => setImmediate(resolve));
        const close = pubsub.close().then(
          () => 'resolved',
          error => error,
        );
        return Promise.all([unsubscribe, close]);
      });

      expect(result).toEqual(['resolved', 'resolved']);
      expect(unhandled).toEqual([]);
    });

    it('does not reject a membership change with a stale write error once the retry is acknowledged', async () => {
      const path = await socketPath();
      const broker = await startAckingBroker(path);
      const pubsub = new UnixSocketPubSub(path);
      pubsubs.push(pubsub);
      await pubsub.subscribe('topic-a', vi.fn());

      try {
        const { result, unhandled } = await collectUnhandledRejections(async () => {
          // The broker keeps listening, so the retry reconnects to it after the
          // first write fails against the dropped connection.
          broker.dropClients();
          return pubsub.subscribe('topic-b', vi.fn()).then(
            () => 'resolved',
            error => error,
          );
        });

        expect(result).toBe('resolved');
        expect(unhandled).toEqual([]);
      } finally {
        await pubsub.close();
        await broker.stop();
      }
    });

    it('does not restore broker membership for a group callback that is unsubscribing during reconnect', async () => {
      const path = await socketPath();
      const members = new Map<net.Socket, Set<string>>();
      const deferredAcks: Array<() => void> = [];
      let deferAcks = false;
      const server = net.createServer((socket: net.Socket) => {
        members.set(socket, new Set());
        socket.on('close', () => members.delete(socket));
        socket.on('error', () => {});
        socket.setEncoding('utf8');
        let pending = '';
        socket.on('data', (chunk: string) => {
          pending += chunk;
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            const frame = JSON.parse(line);
            if (frame.type !== 'subscribe' && frame.type !== 'unsubscribe') continue;
            const key = `${frame.topic}:${frame.group}`;
            if (frame.type === 'subscribe') members.get(socket)?.add(key);
            else members.get(socket)?.delete(key);
            const type = frame.type === 'subscribe' ? 'subscribed' : 'unsubscribed';
            const ack = () => socket.write(`${JSON.stringify({ type, topic: frame.topic, group: frame.group })}\n`);
            if (deferAcks) deferredAcks.push(ack);
            else ack();
          }
        });
      });
      await new Promise<void>(resolve => server.listen(path, () => resolve()));
      const pubsub = new UnixSocketPubSub(path);
      pubsubs.push(pubsub);
      const leaving = vi.fn();
      await pubsub.subscribe('topic-a', vi.fn(), { group: 'workers' });
      await pubsub.subscribe('topic-b', leaving, { group: 'workers' });

      try {
        // Drop the client and hold acks so the reconnect's resubscribe pauses on
        // topic-a while topic-b is being unsubscribed.
        deferAcks = true;
        for (const socket of members.keys()) socket.destroy();
        await waitFor(() => expect(deferredAcks).toHaveLength(1));

        const unsubscribe = pubsub.unsubscribe('topic-b', leaving);
        await waitFor(() => expect(deferredAcks).toHaveLength(2));

        deferAcks = false;
        deferredAcks[0]!();
        // Let the resubscribe loop move on to topic-b before the unsubscribe is acknowledged.
        await new Promise(resolve => setTimeout(resolve, 50));
        deferredAcks[1]!();
        await unsubscribe;
        await new Promise(resolve => setTimeout(resolve, 50));

        const liveMembership = [...members.values()].some(keys => keys.has('topic-b:workers'));
        expect(liveMembership).toBe(false);
      } finally {
        await pubsub.close();
        for (const socket of members.keys()) socket.destroy();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('rejects publish with a closed-transport error when close races broker loss', async () => {
      const path = await socketPath();
      const broker = await startAckingBroker(path);
      const pubsub = new UnixSocketPubSub(path);
      pubsubs.push(pubsub);
      await pubsub.subscribe('topic-a', vi.fn());

      const { result, unhandled } = await collectUnhandledRejections(async () => {
        await broker.stop();
        const publish = pubsub.publish('topic-a', makeEvent()).then(
          () => 'resolved',
          error => error,
        );
        await Promise.resolve();
        await pubsub.close();
        return publish;
      });

      expect(result).toBeInstanceOf(Error);
      expect((result as Error).message).toBe('UnixSocketPubSub is closed');
      expect(unhandled).toEqual([]);
    });
  });

  it('reconnects when the broker drops the connection while it is resubscribing', async () => {
    const path = await socketPath();
    const sockets = new Set<net.Socket>();
    // The next connection is dropped as soon as it is accepted, like a broker
    // that accepted it while closing, so the client's resubscribe write fails.
    let dropNextConnection = false;
    let ackedConnections = 0;
    const server = net.createServer((socket: net.Socket) => {
      if (dropNextConnection) {
        dropNextConnection = false;
        socket.destroy();
        return;
      }
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.setEncoding('utf8');
      let counted = false;
      socket.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line);
          if (frame.type !== 'subscribe') continue;
          if (!counted) ackedConnections += 1;
          counted = true;
          socket.write(`${JSON.stringify({ type: 'subscribed', topic: frame.topic })}\n`);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve());
    });
    const pubsub = new UnixSocketPubSub(path);
    pubsubs.push(pubsub);

    try {
      await pubsub.subscribe('topic-a', vi.fn());
      expect(ackedConnections).toBe(1);

      dropNextConnection = true;
      for (const socket of sockets) socket.destroy();

      // Before the fix the reconnect waited on itself forever after the drop.
      await waitFor(() => expect(ackedConnections).toBe(2), 2000);
      await pubsub.subscribe('topic-b', vi.fn());
    } finally {
      await pubsub.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('does not re-send duplicate callback subscriptions to the broker', async () => {
    const path = await socketPath();
    let subscribeCount = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket: net.Socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line);
          if (frame.type !== 'subscribe') continue;
          subscribeCount += 1;
          socket.write(`${JSON.stringify({ type: 'subscribed', topic: frame.topic })}\n`);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve());
    });
    const pubsub = new UnixSocketPubSub(path);
    pubsubs.push(pubsub);
    const cb = vi.fn();

    try {
      await pubsub.subscribe('topic-a', cb);
      await pubsub.subscribe('topic-a', cb);
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    expect(subscribeCount).toBe(1);
    await waitFor(() => {
      expect(pubsub.isBroker).toBe(true);
    });
    await pubsub.publish('topic-a', makeEvent({ type: 'after-duplicate-subscribe' }));
    await waitFor(() => {
      expect(cb).toHaveBeenCalledTimes(1);
    });
  });

  it('promotes another instance after the broker closes', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const follower = new UnixSocketPubSub(path);
    pubsubs.push(broker, follower);

    const cb = vi.fn();
    await broker.subscribe('topic-a', vi.fn());
    await follower.subscribe('topic-a', cb);
    expect(broker.isBroker).toBe(true);

    await broker.close();
    pubsubs.splice(pubsubs.indexOf(broker), 1);

    await follower.publish('topic-a', makeEvent({ type: 'after-close' }));

    await waitFor(() => {
      expect(follower.isBroker).toBe(true);
      expect(cb).toHaveBeenCalledTimes(1);
    });
  });

  it('preserves grouped subscriptions when a follower becomes the broker', async () => {
    const path = await socketPath();
    const broker = new UnixSocketPubSub(path);
    const follower = new UnixSocketPubSub(path);
    pubsubs.push(broker, follower);

    const worker = vi.fn();
    await broker.subscribe('topic-a', vi.fn(), { group: 'workers' });
    await follower.subscribe('topic-a', worker, { group: 'workers' });

    await broker.close();
    pubsubs.splice(pubsubs.indexOf(broker), 1);
    await follower.publish('topic-a', makeEvent({ type: 'after-grouped-close' }));

    await waitFor(() => {
      expect(follower.isBroker).toBe(true);
      expect(worker).toHaveBeenCalledTimes(1);
    });
  });

  const maxSocketPathBytes = ({ darwin: 104, linux: 108 } as Record<string, number>)[process.platform];
  it.skipIf(!maxSocketPathBytes)('becomes the broker at a socket path of the maximum platform length', async () => {
    const base = await socketPath('');
    const basenameBytes = Buffer.byteLength('.leases.sock');
    // base + '/' + padding + '/' + basename
    const padding = maxSocketPathBytes! - Buffer.byteLength(base) - 2 - basenameBytes;
    expect(padding).toBeGreaterThan(0);
    const dir = join(base, 'd'.repeat(padding));
    await mkdir(dir);
    const path = join(dir, '.leases.sock');
    expect(Buffer.byteLength(path)).toBe(maxSocketPathBytes);

    const first = new UnixSocketPubSub(path);
    const second = new UnixSocketPubSub(path);
    pubsubs.push(first, second);
    const received = vi.fn();
    await first.subscribe('limit', received);
    await second.publish('limit', makeEvent({ type: 'limit' }));

    await waitFor(() => expect(received).toHaveBeenCalledTimes(1));
  });

  it.each(['s', 'ab'])('elects a broker at the short socket name %s', async name => {
    const path = await socketPath(name);
    const first = new UnixSocketPubSub(path);
    const second = new UnixSocketPubSub(path);
    pubsubs.push(first, second);
    const received = vi.fn();
    await first.subscribe('short', received);
    await second.publish('short', makeEvent({ type: 'short' }));

    await waitFor(() => expect(received).toHaveBeenCalledTimes(1));
  });

  it('reclaims a stale socket file', async () => {
    const path = await socketPath();
    await writeFile(path, 'stale');
    const pubsub = new UnixSocketPubSub(path);
    pubsubs.push(pubsub);

    const cb = vi.fn();
    await pubsub.subscribe('topic-a', cb);
    await pubsub.publish('topic-a', makeEvent({ type: 'reclaimed' }));

    expect(pubsub.isBroker).toBe(true);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  describe('filesystem leases', () => {
    it('allows exactly one process-local instance to acquire a shared key', async () => {
      const first = new UnixSocketPubSub(await socketPath('first.sock'));
      const second = new UnixSocketPubSub(await socketPath('second.sock'));
      pubsubs.push(first, second);

      const results = await Promise.all([
        first.acquireLease('thread-key', 'first-owner', 10_000),
        second.acquireLease('thread-key', 'second-owner', 10_000),
      ]);

      expect(results.filter(result => result.acquired)).toHaveLength(1);
      const winner = results.find(result => result.acquired)!.owner;
      const loser = results.find(result => !result.acquired)!;
      expect(loser.owner).toBe(winner);
      await expect(first.getLeaseOwner('thread-key')).resolves.toBe(winner);
      await expect(second.getLeaseOwner('thread-key')).resolves.toBe(winner);
    });

    it('does not reap a live mutation lock written before lock tokens were added', async () => {
      const first = new UnixSocketPubSub(await socketPath('first.sock'));
      const second = new UnixSocketPubSub(await socketPath('second.sock'));
      pubsubs.push(first, second);
      await first.acquireLease('setup-key', 'setup-owner', 10_000);
      await first.releaseLease('setup-key', 'setup-owner');

      const key = 'legacy-lock-key';
      const fileName = createHash('sha256').update(key).digest('hex');
      const lockPath = join(tempDir!, 'leases', 'mutations', `${fileName}.lock`);
      const processMarker = JSON.parse(
        await readFile(join(tempDir!, 'leases', 'processes', `${process.pid}.json`), 'utf8'),
      );
      await writeFile(lockPath, JSON.stringify(processMarker));

      let settled = false;
      const acquisition = second.acquireLease(key, 'second-owner', 10_000).then(result => {
        settled = true;
        return result;
      });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(settled).toBe(false);

      await rm(lockPath);
      await expect(acquisition).resolves.toEqual({ acquired: true, owner: 'second-owner' });
    });

    it('does not let a stale recovery marker remove a replacement lock', async () => {
      const first = new UnixSocketPubSub(await socketPath('first.sock'));
      const second = new UnixSocketPubSub(await socketPath('second.sock'));
      pubsubs.push(first, second);
      await first.acquireLease('setup-key', 'setup-owner', 10_000);
      await first.releaseLease('setup-key', 'setup-owner');

      const key = 'replacement-lock-key';
      const fileName = createHash('sha256').update(key).digest('hex');
      const lockPath = join(tempDir!, 'leases', 'mutations', `${fileName}.lock`);
      const recoveryDirectory = `${lockPath}.recoveries`;
      const recoveryPath = join(recoveryDirectory, 'stale-token.marker');
      await mkdir(recoveryDirectory, { recursive: true });
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 2_147_483_647, processNonce: 'dead-process', token: 'stale-token' }),
      );
      await link(lockPath, recoveryPath);
      await rm(lockPath);

      const processMarker = JSON.parse(
        await readFile(join(tempDir!, 'leases', 'processes', `${process.pid}.json`), 'utf8'),
      );
      await writeFile(lockPath, JSON.stringify({ ...processMarker, token: 'replacement-token' }));

      let settled = false;
      const acquisition = second.acquireLease(key, 'second-owner', 10_000).then(result => {
        settled = true;
        return result;
      });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(settled).toBe(false);

      await rm(lockPath);
      await expect(acquisition).resolves.toEqual({ acquired: true, owner: 'second-owner' });
    });

    it('completes an abandoned stale-lock recovery before admitting a new mutation', async () => {
      const firstPath = await socketPath('first.sock');
      const secondPath = await socketPath('second.sock');
      const key = 'recovery-key';
      const fileName = createHash('sha256').update(key).digest('hex');
      const mutationDirectory = join(tempDir!, 'leases', 'mutations');
      const lockPath = join(mutationDirectory, `${fileName}.lock`);
      const recoveryDirectory = `${lockPath}.recoveries`;
      const recoveryPath = join(recoveryDirectory, 'stale-token.marker');
      await mkdir(recoveryDirectory, { recursive: true });
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 2_147_483_647, processNonce: 'dead-process', token: 'stale-token' }),
      );
      await link(lockPath, recoveryPath);
      await writeFile(
        `${recoveryPath}.owner`,
        JSON.stringify({ pid: 2_147_483_647, processNonce: 'dead-recovery-owner', token: 'dead-owner-token' }),
      );

      const first = new UnixSocketPubSub(firstPath);
      const second = new UnixSocketPubSub(secondPath);
      pubsubs.push(first, second);
      const results = await Promise.all([
        first.acquireLease(key, 'first-owner', 10_000),
        second.acquireLease(key, 'second-owner', 10_000),
      ]);

      expect(results.filter(result => result.acquired)).toHaveLength(1);
      const winner = results.find(result => result.acquired)!.owner;
      await expect(first.getLeaseOwner(key)).resolves.toBe(winner);
      await expect(second.getLeaseOwner(key)).resolves.toBe(winner);
    });

    it('lets close interrupt a lease operation waiting on a held mutation lock', async () => {
      const first = new UnixSocketPubSub(await socketPath('first.sock'));
      const second = new UnixSocketPubSub(await socketPath('second.sock'));
      pubsubs.push(first, second);
      await first.acquireLease('setup-key', 'setup-owner', 10_000);
      await first.releaseLease('setup-key', 'setup-owner');

      const key = 'held-lock-key';
      const fileName = createHash('sha256').update(key).digest('hex');
      const lockPath = join(tempDir!, 'leases', 'mutations', `${fileName}.lock`);
      const processMarker = JSON.parse(
        await readFile(join(tempDir!, 'leases', 'processes', `${process.pid}.json`), 'utf8'),
      );
      await writeFile(lockPath, JSON.stringify({ ...processMarker, token: 'held-token' }));

      const acquisitionResult = Promise.allSettled([second.acquireLease(key, 'second-owner', 10_000)]);
      await new Promise(resolve => setTimeout(resolve, 30));
      const closeResult = await Promise.race([
        second.close().then(() => 'closed'),
        new Promise<'timed-out'>(resolve => setTimeout(() => resolve('timed-out'), 50)),
      ]);

      await rm(lockPath);
      const [acquisition] = await acquisitionResult;
      expect(closeResult).toBe('closed');
      expect(acquisition).toMatchObject({
        status: 'rejected',
        reason: new Error('UnixSocketPubSub is closed'),
      });
    });

    it('finishes a release that started before close', async () => {
      const pubsub = new UnixSocketPubSub(await socketPath('first.sock'));
      pubsubs.push(pubsub);
      const key = 'released-at-shutdown';
      const leasePath = join(tempDir!, 'leases', `${createHash('sha256').update(key).digest('hex')}.json`);
      await pubsub.acquireLease(key, 'owner', 10_000);
      await expect(readFile(leasePath, 'utf8')).resolves.toContain('owner');

      // A fast shutdown: a claim's release is fired, then the pubsub closes before it settles.
      const release = pubsub.releaseLease(key, 'owner');
      await pubsub.close();

      await expect(release).resolves.toBeUndefined();
      await expect(readFile(leasePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(pubsub.releaseLease(key, 'owner')).rejects.toThrow('UnixSocketPubSub is closed');
    });

    it('stops waiting for a release blocked on a held mutation lock once close gives up', async () => {
      const first = new UnixSocketPubSub(await socketPath('first.sock'));
      const second = new UnixSocketPubSub(await socketPath('second.sock'));
      pubsubs.push(first, second);
      await first.acquireLease('setup-key', 'setup-owner', 10_000);
      await first.releaseLease('setup-key', 'setup-owner');

      const key = 'held-release-key';
      const fileName = createHash('sha256').update(key).digest('hex');
      const lockPath = join(tempDir!, 'leases', 'mutations', `${fileName}.lock`);
      const processMarker = JSON.parse(
        await readFile(join(tempDir!, 'leases', 'processes', `${process.pid}.json`), 'utf8'),
      );
      await writeFile(lockPath, JSON.stringify({ ...processMarker, token: 'held-token' }));

      const releaseResult = Promise.allSettled([second.releaseLease(key, 'second-owner')]);
      await new Promise(resolve => setTimeout(resolve, 30));
      const closeResult = await Promise.race([
        second.close().then(() => 'closed'),
        new Promise<'timed-out'>(resolve => setTimeout(() => resolve('timed-out'), 3_000)),
      ]);

      await rm(lockPath);
      const [release] = await releaseResult;
      expect(closeResult).toBe('closed');
      expect(release).toMatchObject({ status: 'rejected', reason: new Error('UnixSocketPubSub is closed') });
    });

    it('keeps a live lease after a temp cleaner deletes the process marker', async () => {
      const pubsub = new UnixSocketPubSub(await socketPath('first.sock'));
      pubsubs.push(pubsub);
      await pubsub.acquireLease('thread-key', 'owner', 10_000);

      // macOS removes /tmp files left unmodified for days, under a process that has run that long.
      const processDirectory = join(tempDir!, 'leases', 'processes');
      await rm(processDirectory, { recursive: true });

      await expect(pubsub.renewLease('thread-key', 'owner', 10_000)).resolves.toBe(true);
      await expect(pubsub.getLeaseOwner('thread-key')).resolves.toBe('owner');
      await expect(readFile(join(processDirectory, `${process.pid}.json`), 'utf8')).resolves.toContain(
        `"pid":${process.pid}`,
      );
    });

    it('renews, transfers, and owner-guards release without an unowned gap', async () => {
      const first = new UnixSocketPubSub(await socketPath('first.sock'));
      const second = new UnixSocketPubSub(await socketPath('second.sock'));
      pubsubs.push(first, second);

      await expect(first.acquireLease('thread-key', 'first-owner', 10_000)).resolves.toEqual({
        acquired: true,
        owner: 'first-owner',
      });
      await expect(second.renewLease('thread-key', 'second-owner', 10_000)).resolves.toBe(false);
      await expect(first.transferLease('thread-key', 'first-owner', 'second-owner', 10_000)).resolves.toBe(true);
      await expect(first.renewLease('thread-key', 'first-owner', 10_000)).resolves.toBe(false);

      await first.releaseLease('thread-key', 'first-owner');
      await expect(second.getLeaseOwner('thread-key')).resolves.toBe('second-owner');
      await second.releaseLease('thread-key', 'second-owner');
      await expect(first.getLeaseOwner('thread-key')).resolves.toBeUndefined();
    });

    it('reclaims an expired lease', async () => {
      vi.useFakeTimers();
      try {
        const first = new UnixSocketPubSub(await socketPath('first.sock'));
        const second = new UnixSocketPubSub(await socketPath('second.sock'));
        pubsubs.push(first, second);

        await first.acquireLease('thread-key', 'first-owner', 100);
        await vi.advanceTimersByTimeAsync(101);

        await expect(second.acquireLease('thread-key', 'second-owner', 100)).resolves.toEqual({
          acquired: true,
          owner: 'second-owner',
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('local nack redelivery', () => {
    it('redelivers nacked events to the same subscriber with bumped deliveryAttempt', async () => {
      const path = await socketPath();
      const pubsub = new UnixSocketPubSub(path);
      pubsubs.push(pubsub);

      const attempts: number[] = [];
      let nacksRemaining = 2;
      await pubsub.subscribe('topic-a', async (event, _ack, nack) => {
        attempts.push(event.deliveryAttempt ?? 1);
        if (nacksRemaining > 0) {
          nacksRemaining--;
          await nack?.();
        }
      });

      await pubsub.publish('topic-a', makeEvent({ type: 'redelivered' }));

      await waitFor(() => {
        expect(attempts.length).toBe(3);
      });
      // Contract from Event type: deliveryAttempt starts at 1 and increments
      // on each redelivery so consumers can see how many times they've seen
      // the same logical event.
      expect(attempts).toEqual([1, 2, 3]);
    });

    it('caps local redeliveries so a permanently-nacking subscriber does not loop forever', async () => {
      const path = await socketPath();
      const pubsub = new UnixSocketPubSub(path);
      pubsubs.push(pubsub);

      let deliveries = 0;
      await pubsub.subscribe('topic-a', async (_event, _ack, nack) => {
        deliveries++;
        await nack?.();
      });

      await pubsub.publish('topic-a', makeEvent({ type: 'poison' }));

      // The redelivery schedule is bounded: with the current internal
      // constants the entire chain finishes in well under 3s. We don't
      // pin to a specific count because that's an internal tuning knob,
      // but we do prove the cap holds:
      //   1. wait past any plausible redelivery window,
      //   2. sample the count,
      //   3. wait again,
      //   4. assert the count did not move.
      // This catches the "retries are unbounded" regression that a single
      // short timeout would silently let through.
      await new Promise(resolve => setTimeout(resolve, 3000));
      const settled = deliveries;
      await new Promise(resolve => setTimeout(resolve, 1000));

      expect(deliveries).toBe(settled);
      // Sanity: there was at least one nack-driven redelivery, and the
      // total is small (current cap is 1 initial + 6 redeliveries = 7;
      // leave headroom so light tuning doesn't break the test).
      expect(deliveries).toBeGreaterThanOrEqual(2);
      expect(deliveries).toBeLessThanOrEqual(10);
    }, 10_000);

    it('does not redeliver after the subscription is removed', async () => {
      const path = await socketPath();
      const pubsub = new UnixSocketPubSub(path);
      pubsubs.push(pubsub);

      let deliveries = 0;
      const cb = async (_event: Event, _ack?: () => Promise<void>, nack?: () => Promise<void>): Promise<void> => {
        deliveries++;
        await nack?.();
        await pubsub.unsubscribe('topic-a', cb);
      };
      await pubsub.subscribe('topic-a', cb);

      await pubsub.publish('topic-a', makeEvent({ type: 'unsubscribed' }));

      await new Promise(resolve => setTimeout(resolve, 500));
      expect(deliveries).toBe(1);
    });
  });
});
