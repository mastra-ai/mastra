import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';

/**
 * What happens to a command a client sent: forwarded (nothing returned), lost
 * with its connection (`drop`), or answered by the server with the value of a
 * Lua expression instead of being run.
 */
type Verdict = void | 'drop' | { reply: string };
type Intercept = (command: string[], connection: ProxyConnection) => Verdict | Promise<Verdict>;

export interface ProxyConnection {
  /** Position in the order the proxy accepted connections. A pubsub opens its writer first. */
  readonly index: number;
  /** Every command received so far, name in upper case. */
  readonly commands: string[][];
  closed: boolean;
  destroy(): void;
  /** Keep the server's replies back until `gate`. Resolves once a reply is held. */
  holdReplies(gate: Promise<void>): Promise<void>;
}

/** Commands a server still runs while it loads its dataset. */
const CONNECTION_SETUP = new Set(['CLIENT', 'HELLO', 'AUTH', 'SELECT']);

/** Split complete RESP request arrays (`*N\r\n$len\r\narg\r\n...`) off the front of `buf`. */
function takeCommands(buf: Buffer): { commands: Array<{ args: string[]; raw: Buffer }>; rest: Buffer } {
  const commands: Array<{ args: string[]; raw: Buffer }> = [];
  let offset = 0;
  outer: while (offset < buf.length) {
    let lineEnd = buf.indexOf('\r\n', offset);
    if (lineEnd === -1) break;
    const argc = Number(buf.toString('latin1', offset + 1, lineEnd));
    let cursor = lineEnd + 2;
    const args: string[] = [];
    for (let i = 0; i < argc; i++) {
      lineEnd = buf.indexOf('\r\n', cursor);
      if (lineEnd === -1) break outer;
      const start = lineEnd + 2;
      const end = start + Number(buf.toString('latin1', cursor + 1, lineEnd));
      if (buf.length < end + 2) break outer;
      args.push(buf.toString('utf8', start, end));
      cursor = end + 2;
    }
    args[0] = args[0]!.toUpperCase();
    commands.push({ args, raw: buf.subarray(offset, cursor) });
    offset = cursor;
  }
  return { commands, rest: buf.subarray(offset) };
}

/** An EVAL that makes the server send `reply` (a Lua expression), which keeps replies in command order. */
function replyWith(reply: string): string {
  const args = ['EVAL', `return ${reply}`, '0'];
  return `*${args.length}\r\n${args.map(arg => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join('')}`;
}

/**
 * TCP proxy in front of the server under test. Every client speaks the same
 * wire protocol, so faults injected here need no knowledge of the client.
 */
export class StreamsProxy {
  /** Sees every command before it is forwarded. Commands of one connection stay in order. */
  intercept?: Intercept;
  readonly connections: ProxyConnection[] = [];
  /** Names of the commands `refuse` and `restart` answered with an error. */
  readonly refused: string[] = [];
  readonly #sockets = new Set<Socket>();
  readonly #target: URL;
  #port = 0;
  readonly #server = createServer(client => this.#accept(client));

  private constructor(url: string) {
    this.#target = new URL(url);
  }

  static async start(url: string): Promise<StreamsProxy> {
    const proxy = new StreamsProxy(url);
    await proxy.start();
    return proxy;
  }

  get url(): string {
    return `${this.#target.protocol}//127.0.0.1:${this.#port}`;
  }

  /** Accept connections, on the same port as before a `stop()`. */
  async start(): Promise<void> {
    await new Promise<void>(resolve => this.#server.listen(this.#port, '127.0.0.1', () => resolve()));
    this.#port = (this.#server.address() as AddressInfo).port;
  }

  /** Cut every connection and refuse new ones, as a stopped server does. */
  async stop(): Promise<void> {
    const closed = this.refuseNew();
    this.sever();
    await closed;
  }

  /** Refuse new connections and keep the open ones. Resolves once those have ended. */
  refuseNew(): Promise<void> {
    if (!this.#server.listening) return Promise.resolve();
    return new Promise(resolve => this.#server.close(() => resolve()));
  }

  /** Cut every open connection. */
  sever(): void {
    for (const socket of this.#sockets) socket.destroy();
  }

  /**
   * Answer every command with `error` for `ms`, except the ones a loading
   * server still runs. MULTI is accepted and its EXEC aborts, as on a real
   * server that refused the queued commands. Resolves when the window closes.
   */
  async refuse(error: string, ms: number): Promise<void> {
    const inMulti = new WeakSet<ProxyConnection>();
    let open = true;
    this.intercept = ([name], connection) => {
      // A transaction refused in the window aborts even if its EXEC arrives after it.
      if ((!open && !inMulti.has(connection)) || CONNECTION_SETUP.has(name!)) return;
      if (name === 'MULTI') {
        inMulti.add(connection);
        return { reply: `redis.status_reply('OK')` };
      }
      if (name === 'EXEC') {
        inMulti.delete(connection);
        return { reply: `redis.error_reply('EXECABORT Transaction discarded because of previous errors.')` };
      }
      this.refused.push(name!);
      return { reply: `redis.error_reply(${JSON.stringify(error)})` };
    };
    await new Promise(resolve => setTimeout(resolve, ms));
    open = false;
  }

  /** Cut every connection, then `refuse`: a restarted server replaying its dataset. */
  restart(error: string, ms: number): Promise<void> {
    const window = this.refuse(error, ms);
    this.sever();
    return window;
  }

  close(): Promise<void> {
    return this.stop();
  }

  #accept(client: Socket): void {
    const upstream = connect(Number(this.#target.port || 6379), this.#target.hostname);
    let gate: Promise<void> | undefined;
    let onHeld: (() => void) | undefined;
    const connection: ProxyConnection = {
      index: this.connections.length,
      commands: [],
      closed: false,
      destroy: () => void client.destroy(),
      holdReplies(until) {
        gate = until;
        return new Promise(resolve => (onHeld = resolve));
      },
    };
    this.connections.push(connection);
    for (const socket of [client, upstream]) {
      this.#sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => this.#sockets.delete(socket));
    }
    client.on('close', () => {
      connection.closed = true;
      upstream.end();
    });
    let answered = Promise.resolve();
    // After the replies still held back, such as the one to a QUIT.
    upstream.on('close', () => void answered.then(() => client.end(() => client.destroy())));

    let pending: Buffer = Buffer.alloc(0);
    let forwarded = Promise.resolve();
    client.on('data', chunk => {
      const { commands, rest } = takeCommands(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const { args, raw } of commands) {
        forwarded = forwarded.then(async () => {
          connection.commands.push(args);
          const verdict = await this.intercept?.(args, connection);
          if (client.destroyed) return;
          if (verdict === 'drop') client.destroy();
          else upstream.write(verdict ? replyWith(verdict.reply) : raw);
        });
      }
    });
    upstream.on('data', chunk => {
      if (!gate) return void client.write(chunk);
      onHeld?.();
      const until = gate;
      answered = answered.then(() => until).then(() => void (client.destroyed || client.write(chunk)));
    });
  }
}

export interface Hold {
  /** Resolves once the command arrived, or for a held reply, once the server answered. */
  reached: Promise<void>;
  release(): void;
}

/** Hold the first command `matches` accepts, or only the server's reply to it, until `release()`. */
export function hold(
  proxy: StreamsProxy,
  matches: (command: string[], connection: ProxyConnection) => boolean,
  what: 'command' | 'reply' = 'command',
): Hold {
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  let held = false;
  let signal!: () => void;
  const reached = new Promise<void>(resolve => (signal = resolve));
  proxy.intercept = async (command, connection) => {
    if (held || !matches(command, connection)) return;
    held = true;
    if (what === 'reply') return void connection.holdReplies(gate).then(signal);
    signal();
    await gate;
  };
  return { reached, release };
}

/** Whether a command writes an event: an XADD, or the script used on the topics that delete handled events. */
const writesEvent = ([name, script]: string[]) => name === 'XADD' || (name === 'EVAL' && script!.includes('XADD'));

/**
 * Cut the connection that carries the first event write. With `before`, the
 * write never reaches the server; with `after`, the server applies it and the
 * reply is lost.
 */
export function dropFirstWrite(
  proxy: StreamsProxy,
  mode: 'before' | 'after',
  options: { stayDown?: boolean } = {},
): { readonly dropped: boolean } {
  let dropped = false;
  const cut = () => {
    dropped = true;
    if (options.stayDown) void proxy.refuseNew();
  };
  proxy.intercept = (command, connection) => {
    if (dropped) return;
    if (mode === 'before') {
      if (!writesEvent(command)) return;
      cut();
      return 'drop';
    }
    if (command[0] === 'MULTI' || writesEvent(command)) void connection.holdReplies(new Promise(() => {}));
    if (command[0] !== 'EXEC' && command[0] !== 'EVAL') return;
    cut();
    // Long enough for the server to apply the write.
    setTimeout(() => connection.destroy(), 50);
  };
  return {
    get dropped() {
      return dropped;
    },
  };
}
