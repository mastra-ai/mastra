import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { createWSMessageEvent, defineWebSocketHelper, WSContext } from 'hono/ws';
import type { UpgradeWebSocket, WSReadyState } from 'hono/ws';
import type { RawData, WebSocket, WebSocketServer } from 'ws';

/**
 * A Node.js server that emits `upgrade` events, such as the one returned by
 * `serve()` from `@hono/node-server`.
 */
export interface UpgradableServer {
  on(event: 'upgrade', listener: (request: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
}

export interface NodeWebSocket {
  /** Route `upgrade` events from a running server through the Hono app. */
  injectWebSocket: (server: UpgradableServer) => void;
  upgradeWebSocket: UpgradeWebSocket<WebSocket>;
}

interface RequestableApp {
  // Method syntax keeps this assignable from any `Hono<E>`, whose env parameter is typed by `E`.
  request(input: URL, init: RequestInit, env: UpgradeEnv): Response | Promise<Response>;
}

interface Waiter {
  resolve: (ws: WebSocket) => void;
  connectionSymbol: symbol;
}

interface UpgradeEnv {
  incoming: IncomingMessage;
  outgoing: undefined;
  [CONNECTION_SYMBOL_KEY]?: symbol;
}

const CONNECTION_SYMBOL_KEY = Symbol('CONNECTION_SYMBOL_KEY');

// Node has no global CloseEvent/ErrorEvent before v23, so events carry their fields on a plain Event.
function createEvent<T extends object>(type: string, fields: T): Event & T {
  return Object.assign(new Event(type), fields);
}

function toMessageData(data: RawData, isBinary: boolean): string | ArrayBuffer {
  if (data instanceof ArrayBuffer) {
    return isBinary ? data : Buffer.from(data).toString('utf-8');
  }
  const chunk = Array.isArray(data) ? Buffer.concat(data) : data;
  if (!isBinary) {
    return chunk.toString('utf-8');
  }
  return new Uint8Array(chunk).buffer;
}

/**
 * WebSocket support for Hono apps served by Node.js, built on `ws`.
 *
 * The upgrade request is dispatched through the Hono app, so middleware such as
 * auth and origin checks runs before the handshake completes; the socket is only
 * accepted when the route answered with `upgradeWebSocket`.
 *
 * This replaces `@hono/node-ws`, which is deprecated and only supports Hono 4.
 * `@hono/node-server` now ships WebSocket support of its own, but it must be
 * configured on `serve()` and only works with that copy's `upgradeWebSocket`,
 * which would break the `injectWebSocket(server)` contract existing servers use.
 */
export function createNodeWebSocket(app: RequestableApp, WebSocketServerCtor: typeof WebSocketServer): NodeWebSocket {
  const wss = new WebSocketServerCtor({ noServer: true });
  const waiters = new Map<IncomingMessage, Waiter>();

  const reject = (socket: Duplex, status: number) => {
    socket.end(`HTTP/1.1 ${status} \r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  const injectWebSocket = (server: UpgradableServer) => {
    server.on('upgrade', async (request, socket, head) => {
      let url: URL;
      try {
        url = new URL(request.url ?? '/', 'http://localhost');
      } catch {
        reject(socket, 400);
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (!value) continue;
        headers.append(key, Array.isArray(value) ? value[0]! : value);
      }

      const env: UpgradeEnv = { incoming: request, outgoing: undefined };
      let status = 500;
      try {
        status = (await app.request(url, { headers }, env)).status;
      } catch {
        // Fall through and reject the handshake below.
      }

      // Take the waiter out before the handshake: `ws` aborts a bad handshake
      // without calling back, which would otherwise leave it in the map.
      const waiter = waiters.get(request);
      waiters.delete(request);
      if (!waiter || waiter.connectionSymbol !== env[CONNECTION_SYMBOL_KEY]) {
        reject(socket, status);
        return;
      }

      wss.handleUpgrade(request, socket, head, ws => waiter.resolve(ws));
    });
  };

  const upgradeWebSocket = defineWebSocketHelper<WebSocket, { onError?: (err: unknown) => void }>(
    async (c, events, options) => {
      if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
        return;
      }

      const env = c.env as UpgradeEnv;
      const connectionSymbol = Symbol('connection');
      env[CONNECTION_SYMBOL_KEY] = connectionSymbol;
      const reportError = options?.onError ?? console.error;

      const ready = new Promise<WebSocket>(resolve => {
        waiters.set(env.incoming, { resolve, connectionSymbol });
      });

      void ready.then(ws => {
        // Messages can arrive before `onOpen` runs; hold them until it has.
        const early: Array<[RawData, boolean]> = [];
        const buffer = (data: RawData, isBinary: boolean) => early.push([data, isBinary]);
        ws.on('message', buffer);

        const ctx = new WSContext<WebSocket>({
          close: (code, reason) => ws.close(code, reason),
          protocol: ws.protocol,
          raw: ws,
          get readyState() {
            return ws.readyState as WSReadyState;
          },
          send: (source, opts) => ws.send(source, { compress: opts.compress }),
          url: new URL(c.req.url),
        });

        try {
          events.onOpen?.(new Event('open'), ctx);
        } catch (e) {
          reportError(e);
        }

        const handleMessage = (data: RawData, isBinary: boolean) => {
          try {
            events.onMessage?.(createWSMessageEvent(toMessageData(data, isBinary)), ctx);
          } catch (e) {
            reportError(e);
          }
        };

        ws.off('message', buffer);
        for (const [data, isBinary] of early) handleMessage(data, isBinary);
        ws.on('message', handleMessage);

        ws.on('close', (code, reason) => {
          try {
            events.onClose?.(createEvent('close', { code, reason: reason.toString(), wasClean: code === 1000 }), ctx);
          } catch (e) {
            reportError(e);
          }
        });

        ws.on('error', error => {
          try {
            events.onError?.(createEvent('error', { error, message: error.message }), ctx);
          } catch (e) {
            reportError(e);
          }
        });
      });

      return new Response();
    },
  );

  return { injectWebSocket, upgradeWebSocket };
}
