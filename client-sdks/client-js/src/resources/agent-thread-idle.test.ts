import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MastraClient } from '../client';

// A connection a phone leaves on a dead network can stay open without failing, and nothing more arrives on it. The
// Mastra server writes at least a heartbeat comment every 25 seconds on a thread stream, so a client that hears nothing
// for longer than that can take the stream for dead instead of waiting on it forever. Over real HTTP.
describe('a thread subscription that goes silent', () => {
  let client: MastraClient;
  let close: () => Promise<void>;
  let streams: ServerResponse[];
  let closedByClient: number;
  let heartbeats: ReturnType<typeof setInterval>[];

  beforeEach(async () => {
    streams = [];
    closedByClient = 0;
    heartbeats = [];
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': connected\n\n');
      req.on('close', () => closedByClient++);
      streams.push(res);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    client = new MastraClient({ baseUrl: `http://127.0.0.1:${address.port}`, retries: 0 });
    close = () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close(error => (error ? reject(error) : resolve()));
      });
  });

  afterEach(async () => {
    heartbeats.forEach(clearInterval);
    await close();
  });

  const beatEvery = (stream: ServerResponse, ms: number) =>
    heartbeats.push(setInterval(() => stream.write(': heartbeat\n\n'), ms));

  it('fails once the stream sends nothing, heartbeats included, for the idle timeout, and closes it', async () => {
    const subscription = await client.getAgent('agent-1').subscribeToThread({ threadId: 'thread-1' });
    const started = Date.now();

    await expect(subscription.processDataStream({ onChunk: () => {}, idleTimeoutMs: 150 })).rejects.toThrow(
      'The stream sent nothing for 150 ms',
    );

    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    await expect.poll(() => closedByClient).toBe(1);
  });

  it('keeps reading a stream that sends heartbeats, however long no chunk comes', async () => {
    const subscription = await client.getAgent('agent-1').subscribeToThread({ threadId: 'thread-1' });
    await expect.poll(() => streams.length).toBe(1);
    beatEvery(streams[0]!, 50);
    const received: unknown[] = [];

    const reading = subscription.processDataStream({ onChunk: chunk => void received.push(chunk), idleTimeoutMs: 150 });
    await new Promise(resolve => setTimeout(resolve, 500));
    streams[0]!.write(`data: ${JSON.stringify({ type: 'start', runId: 'run-1', from: 'AGENT', payload: {} })}\n\n`);
    await expect.poll(() => received.length).toBe(1);
    streams[0]!.end();

    await expect(reading).resolves.toBeUndefined();
    expect(received).toEqual([{ type: 'start', runId: 'run-1', from: 'AGENT', payload: {} }]);
  });

  it('subscribes again when a silent stream is to be reconnected', async () => {
    const subscription = await client.getAgent('agent-1').subscribeToThread({ threadId: 'thread-1' });

    const reading = subscription.processDataStream({
      onChunk: () => {},
      idleTimeoutMs: 150,
      reconnect: { maxRetries: 1, delayMs: 10 },
    });

    await expect.poll(() => streams.length).toBe(2);
    await expect(reading).rejects.toThrow('The stream sent nothing for 150 ms');
  });

  it('waits on a silent stream as long as it takes when no idle timeout is given', async () => {
    const subscription = await client.getAgent('agent-1').subscribeToThread({ threadId: 'thread-1' });
    let settled = false;

    void subscription.processDataStream({ onChunk: () => {} }).finally(() => (settled = true));
    await new Promise(resolve => setTimeout(resolve, 300));

    expect(settled).toBe(false);
    subscription.unsubscribe();
  });
});
