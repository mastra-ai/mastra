import type { Server } from 'node:http';
import { connect } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import { createNodeWebSocket } from '../node-websocket.js';

interface Received {
  messages: Array<string | ArrayBuffer>;
  closed: Promise<{ code: number; reason: string }>;
}

async function startServer() {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket(app, WebSocketServer);
  const received: Received[] = [];

  app.get('/plain', c => c.text('not a socket', 418));
  app.get(
    '/ws',
    upgradeWebSocket(c => {
      let resolveClosed!: (value: { code: number; reason: string }) => void;
      const entry: Received = {
        messages: [],
        closed: new Promise(resolve => (resolveClosed = resolve)),
      };
      received.push(entry);
      return {
        onOpen(_event, ws) {
          ws.send(`hello ${c.req.query('name')}`);
        },
        onMessage(event, ws) {
          const data = event.data;
          entry.messages.push(data as string | ArrayBuffer);
          if (typeof data === 'string') ws.send(`echo ${data}`);
        },
        onClose(event) {
          resolveClosed({ code: event.code, reason: event.reason });
        },
      };
    }),
  );

  const server = serve({ fetch: app.fetch, port: 0 }) as Server;
  injectWebSocket(server);
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Failed to get server address');
  return { server, port: address.port, received };
}

function nextMessage(socket: WebSocket): Promise<string> {
  return new Promise(resolve => socket.once('message', data => resolve(data.toString())));
}

describe('createNodeWebSocket', () => {
  let server: Server | undefined;

  afterEach(async () => {
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it('runs the route handler and exchanges text and binary messages', async () => {
    const started = await startServer();
    server = started.server;

    const socket = new WebSocket(`ws://localhost:${started.port}/ws?name=mastra`);
    expect(await nextMessage(socket)).toBe('hello mastra');

    socket.send('ping');
    expect(await nextMessage(socket)).toBe('echo ping');

    socket.send(new Uint8Array([1, 2, 3]));
    socket.close(4000, 'done');

    const entry = started.received[0]!;
    expect(await entry.closed).toEqual({ code: 4000, reason: 'done' });
    expect(entry.messages[0]).toBe('ping');
    const binary = entry.messages[1];
    expect(binary).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(binary as ArrayBuffer)]).toEqual([1, 2, 3]);
  });

  it('rejects the handshake with the status of a route that did not upgrade', async () => {
    const started = await startServer();
    server = started.server;

    for (const [path, status] of [
      ['/plain', 418],
      ['/missing', 404],
    ] as const) {
      const socket = new WebSocket(`ws://localhost:${started.port}${path}`);
      const result = await new Promise<number | undefined>(resolve => {
        socket.on('unexpected-response', (_req, res) => resolve(res.statusCode));
        socket.on('open', () => resolve(undefined));
        socket.on('error', () => {});
      });
      socket.terminate();
      expect(result).toBe(status);
    }
  });

  it('answers malformed upgrades with 400 and keeps serving', async () => {
    const started = await startServer();
    server = started.server;

    // An unparseable request target, then a handshake `ws` refuses (no Sec-WebSocket-Key).
    for (const target of ['//[', '/ws']) {
      const response = await new Promise<string>((resolve, reject) => {
        const raw = connect(started.port, 'localhost', () => {
          raw.write(
            `GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\r\n`,
          );
        });
        let data = '';
        raw.on('data', chunk => (data += chunk.toString()));
        raw.on('close', () => resolve(data));
        raw.on('error', reject);
      });
      expect(response, target).toMatch(/^HTTP\/1\.1 400 /);
    }

    const socket = new WebSocket(`ws://localhost:${started.port}/ws?name=after`);
    expect(await nextMessage(socket)).toBe('hello after');
    socket.close();
  });
});
