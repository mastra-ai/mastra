import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';

export const VALKEY_URL = process.env.VALKEY_URL ?? 'valkey://localhost:6381';

/** Host and port of the real server, for a proxy to forward to. */
export function valkeyTarget(url = VALKEY_URL): { host: string; port: number } {
  const parsed = new URL(url);
  return { host: parsed.hostname, port: Number(parsed.port || 6379) };
}

export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

/**
 * Split complete RESP request arrays (`*N\r\n$len\r\narg\r\n...`) off the front
 * of `buf`. Returns each command's name and bytes, and the unparsed remainder.
 * GLIDE speaks RESP3 but, like every client, sends requests as RESP arrays, and
 * pipelines several of them into one chunk.
 */
function takeRespCommands(buf: Buffer): { names: string[]; raws: Buffer[]; rest: Buffer } {
  const names: string[] = [];
  const raws: Buffer[] = [];
  let offset = 0;
  outer: while (offset < buf.length) {
    if (buf[offset] !== 0x2a /* '*' */) throw new Error(`unexpected RESP request byte ${buf[offset]}`);
    let lineEnd = buf.indexOf('\r\n', offset);
    if (lineEnd === -1) break;
    const argc = Number(buf.toString('latin1', offset + 1, lineEnd));
    let cursor = lineEnd + 2;
    let name = '';
    for (let i = 0; i < argc; i++) {
      lineEnd = buf.indexOf('\r\n', cursor);
      if (lineEnd === -1) break outer;
      const len = Number(buf.toString('latin1', cursor + 1, lineEnd));
      const start = lineEnd + 2;
      if (buf.length < start + len + 2) break outer;
      if (i === 0) name = buf.toString('latin1', start, start + len).toUpperCase();
      cursor = start + len + 2;
    }
    names.push(name);
    raws.push(buf.subarray(offset, cursor));
    offset = cursor;
  }
  return { names, raws, rest: buf.subarray(offset) };
}

/** An EVAL that makes the server send `reply` (a Lua expression) as its reply. */
function replyWith(reply: string): string {
  const args = ['EVAL', `return ${reply}`, '0'];
  return `*${args.length}\r\n${args.map(arg => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join('')}`;
}

/**
 * TCP proxy that drops the connection carrying the first write of an event:
 * an XADD (a publish runs it alone or in MULTI/EXEC) or an EVAL (a publish to a
 * topic in `deleteAcknowledgedTopics` runs a script). With `before`, the write
 * never reaches Valkey; with `after`, Valkey applies it and the reply is lost.
 * Every later connection forwards normally, unless `closeListenerAfterDrop` is
 * set: then the proxy stops accepting connections once it drops, like a Valkey
 * that went away and stayed down.
 */
export function makeXaddDropProxy(
  target: { host: string; port: number },
  mode: 'before' | 'after',
  options: { closeListenerAfterDrop?: boolean } = {},
) {
  const sockets = new Set<Socket>();
  let dropped = false;
  const drop = () => {
    dropped = true;
    if (options.closeListenerAfterDrop) server.close();
  };
  const server = createServer(client => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    const upstream = connect(target.port, target.host);
    sockets.add(upstream);
    upstream.on('close', () => {
      sockets.delete(upstream);
      client.destroy();
    });
    upstream.on('error', () => {});
    client.on('close', () => upstream.destroy());
    let pending: Buffer = Buffer.alloc(0);
    let sawWrite = false;
    let inMulti = false;
    let replyLost = false;
    client.on('data', (chunk: Buffer) => {
      if (dropped) return void upstream.write(chunk);
      pending = Buffer.concat([pending, chunk]);
      const { names, rest } = takeRespCommands(pending);
      pending = rest;
      for (const name of names) {
        if (name === 'MULTI') inMulti = true;
        if (name === 'XADD' || name === 'EVAL') sawWrite = true;
      }
      if (sawWrite && mode === 'before') {
        drop();
        return void client.destroy();
      }
      upstream.write(chunk);
      // Wait for EXEC so Valkey applies the transaction, then hide its reply
      // and cut the connection before GLIDE's request timeout fires.
      if (sawWrite && (!inMulti || names.includes('EXEC'))) {
        drop();
        replyLost = true;
        setTimeout(() => client.destroy(), 50);
      }
    });
    upstream.on('data', (chunk: Buffer) => {
      if (!replyLost) client.write(chunk);
    });
  });
  const listening = new Promise<number>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  return {
    listening,
    get dropped() {
      return dropped;
    },
    close() {
      for (const s of sockets) s.destroy();
      return new Promise<void>(r => (server.listening ? server.close(() => r()) : r()));
    },
  };
}

/**
 * TCP proxy in front of Valkey that can simulate a server too busy to answer.
 * During `stall(ms)` every connection stays open and what the client sends is
 * held back, then handed to Valkey in order when the stall ends, the way a
 * server stuck in a slow command works through its input afterwards.
 */
export function makeStallProxy(target: { host: string; port: number }) {
  const sockets = new Set<Socket>();
  const releases = new Set<() => void>();
  let stalling = false;
  const server = createServer(client => {
    const upstream = connect(target.port, target.host);
    let held: Buffer[] = [];
    const release = () => {
      for (const chunk of held) upstream.write(chunk);
      held = [];
    };
    releases.add(release);
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('error', () => {});
    }
    client.on('data', chunk => {
      if (stalling) held.push(chunk);
      else upstream.write(chunk);
    });
    client.on('close', () => {
      releases.delete(release);
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on('close', () => {
      sockets.delete(upstream);
      client.destroy();
    });
    upstream.pipe(client);
  });
  const listening = new Promise<number>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  return {
    listening,
    /** Hold back everything clients send for `ms`. Resolves when the stall ends. */
    stall(ms: number): Promise<void> {
      stalling = true;
      return new Promise(resolve => {
        setTimeout(() => {
          stalling = false;
          for (const release of releases) release();
          resolve();
        }, ms);
      });
    },
    close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      return new Promise<void>(r => (server.listening ? server.close(() => r()) : r()));
    },
  };
}

/**
 * TCP proxy in front of Valkey that can simulate a broker going away.
 * `stop()`/`start()` behave like `docker stop`/`docker start`: every
 * connection is severed and new ones are refused until restarted.
 * `refuseNew()` only refuses new connections and keeps the open ones
 * forwarding, so a client that already connected keeps working while the
 * next one cannot connect. `connections` counts the connections accepted.
 */
export function makeOutageProxy(target: { host: string; port: number }) {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer(client => {
    connections += 1;
    const upstream = connect(target.port, target.host);
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('error', () => {});
    }
    client.on('close', () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on('close', () => {
      sockets.delete(upstream);
      client.destroy();
    });
    client.pipe(upstream);
    upstream.pipe(client);
  });
  const listening = new Promise<number>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  const closeListener = () => new Promise<void>(r => (server.listening ? server.close(() => r()) : r()));
  const sever = () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
  };
  return {
    listening,
    get connections() {
      return connections;
    },
    async stop() {
      await listening;
      const closed = closeListener();
      sever();
      await closed;
    },
    async refuseNew() {
      await listening;
      // Not awaiting the close: it only completes once the open connections end.
      server.close();
    },
    async start() {
      const port = await listening;
      await new Promise<void>(r => server.listen(port, '127.0.0.1', () => r()));
    },
    close() {
      sever();
      return closeListener();
    },
  };
}

/**
 * TCP proxy in front of Valkey that answers like a server loading its dataset.
 * While a loading window is open, every command is answered
 * `-LOADING Valkey is loading the dataset in memory`, except the ones Valkey
 * allows while loading: connection setup (CLIENT, HELLO, AUTH, SELECT) reaches
 * the real server, and MULTI/EXEC answer as a loading server does (the queued
 * commands are refused, so EXEC aborts). Refused commands are swapped for a
 * script that makes the real server send the LOADING reply, which keeps replies
 * in command order. Data in the backing Valkey survives.
 *
 * `load(ms)` keeps open connections, like a replica that starts a full resync
 * under its clients. `restart(ms)` drops every connection first, like a
 * restarted server replaying its RDB/AOF. GLIDE ends its connection handshake
 * with a PING, which a loading server refuses, so after a restart GLIDE does
 * not get a connection up (and sees no LOADING reply) until the window closes.
 * `refused` lists the name of every command answered LOADING. `errorReply` swaps
 * the LOADING reply for another, such as a failover `READONLY`.
 */
export function makeLoadingProxy(
  target: { host: string; port: number },
  errorReply = 'LOADING Valkey is loading the dataset in memory',
) {
  const sockets = new Set<Socket>();
  const refused: string[] = [];
  let loadingUntil = 0;
  let windowTimer: ReturnType<typeof setTimeout> | undefined;
  const server = createServer(client => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});
    const upstream = connect(target.port, target.host);
    sockets.add(upstream);
    upstream.on('close', () => {
      sockets.delete(upstream);
      client.destroy();
    });
    upstream.on('error', () => {});
    client.on('close', () => upstream.destroy());
    upstream.pipe(client);
    let pending: Buffer = Buffer.alloc(0);
    client.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const { names, raws, rest } = takeRespCommands(pending);
      pending = rest;
      for (const [i, name] of names.entries()) {
        if (Date.now() >= loadingUntil) upstream.write(raws[i]!);
        else if (name === 'CLIENT' || name === 'SELECT' || name === 'AUTH' || name === 'HELLO') {
          upstream.write(raws[i]!);
        } else if (name === 'MULTI' || name === 'DISCARD') upstream.write(replyWith(`redis.status_reply('OK')`));
        else if (name === 'EXEC') {
          upstream.write(replyWith(`redis.error_reply('EXECABORT Transaction discarded because of previous errors.')`));
        } else {
          refused.push(name);
          upstream.write(replyWith(`redis.error_reply('${errorReply}')`));
        }
      }
    });
  });
  const listening = new Promise<number>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  const load = (loadingMs: number) => {
    loadingUntil = Date.now() + loadingMs;
    return new Promise<void>(resolve => {
      windowTimer = setTimeout(() => {
        loadingUntil = 0;
        resolve();
      }, loadingMs);
    });
  };
  return {
    listening,
    get refused(): readonly string[] {
      return refused;
    },
    /** Answer LOADING on every connection for `loadingMs`. Resolves when the window closes. */
    load,
    /** Kill every connection, then answer LOADING for `loadingMs`. Resolves when the window closes. */
    restart(loadingMs: number): Promise<void> {
      const window = load(loadingMs);
      for (const s of sockets) s.destroy();
      return window;
    },
    close() {
      if (windowTimer) clearTimeout(windowTimer);
      for (const s of sockets) s.destroy();
      return new Promise<void>(r => server.close(() => r()));
    },
  };
}
