import type { Adapter, Chat } from 'chat';

import type { Mastra } from '../mastra';
import type { AgentChannels, ChannelLogContext } from './agent-channels';
import { runGatewayLoop } from './gateway-loop';
import type { StartGatewaySession } from './gateway-loop';

/**
 * Longest to wait for a connection to end. Discord ignores its abort signal until the
 * login resolves, and Telegram waits for the message it is handling. Must fit in the
 * 6.5s the deployer gives `mastra.shutdown()` after its drain.
 */
export const CLOSE_TIMEOUT_MS = 2_000;
/** How long an adapter gets to disconnect before it is asked again. */
const DISCONNECT_RETRY_MS = 1_000;

/** The optional adapter members core uses to manage a connection. */
type ConnectingAdapter = Adapter & { startGatewayListener?: StartGatewaySession; isPolling?: boolean };

/** The connections of one `Mastra`, by adapter. */
export type ChannelConnections = Map<Adapter, ChannelConnection>;

/**
 * What one adapter keeps open: a gateway session, a socket or a polling loop. There is
 * one per adapter, and it outlives the `AgentChannels` that opened it when another
 * instance starts using the same adapter.
 */
export class ChannelConnection {
  /** The latest `initialize()` using the adapter. Never rejects. The adapter may connect until it settles. */
  startup: Promise<unknown> = Promise.resolve();
  /** The last chat that started with this adapter. Still answers when an instance that took over fails to start. */
  chat: Chat | null = null;
  /** Whether a gateway session should be open. */
  gateway = false;
  log!: (level: 'info' | 'warn' | 'error', message: string, fields?: ChannelLogContext) => void;

  readonly #mastra: Mastra;
  readonly #all: ChannelConnections;
  readonly #adapter: ConnectingAdapter;
  #opened = false;
  #session = new AbortController();
  /** Settles once every gateway loop started so far has ended. */
  #sessionsEnded: Promise<unknown> = Promise.resolve();
  #closed?: Promise<void>;

  constructor(
    mastra: Mastra,
    all: ChannelConnections,
    adapter: Adapter,
    /** The instance that used the adapter last. */
    public owner: AgentChannels,
    public platform: string,
  ) {
    this.#mastra = mastra;
    this.#all = all;
    this.#adapter = adapter;
    this.#session.abort();
    all.set(adapter, this);
  }

  get isClosing(): boolean {
    return this.#closed !== undefined;
  }

  /** Get the adapters ready for another `initialize()`. */
  static async prepare(connections: ChannelConnection[]): Promise<void> {
    const reopened = connections.filter(connection => connection.#opened && !connection.isClosing);
    for (const connection of connections) connection.#opened = true;
    const gateways = reopened.filter(connection => !connection.#session.signal.aborted);
    // While polling, `initialize()` only switches to the new chat. Stopping would wait for the
    // message being handled, and polling again before that adds a second reader.
    const sockets = reopened.filter(connection => !gateways.includes(connection) && !connection.#adapter.isPolling);

    // Sockets first, so that a slow one doesn't keep the gateways offline meanwhile.
    await Promise.all(sockets.map(connection => settlesWithin(connection.#disconnect(), CLOSE_TIMEOUT_MS)));
    // `initialize()` can replace what the abort handler stops, as Photon does with its
    // message pump, so the session has to end first.
    for (const connection of gateways) connection.stopGateway();
    await Promise.all(gateways.map(connection => settlesWithin(connection.#sessionsEnded, CLOSE_TIMEOUT_MS)));
  }

  /** Reopen the gateway session that {@link prepare} ended, after a start that failed. */
  async recover(chat: Chat): Promise<void> {
    if (!this.gateway || !this.#adapter.startGatewayListener) return;
    // The Chat SDK reports the first failure without waiting for the other adapters. Wait for
    // this one, or it could still replace what the new session is about to use.
    await settlesWithin((async () => this.#adapter.initialize(chat))(), CLOSE_TIMEOUT_MS);
    this.startGateway();
  }

  startGateway(): void {
    const { startGatewayListener } = this.#adapter;
    if (!startGatewayListener || !this.#session.signal.aborted) return;
    // A stop or a shutdown wins over a start that was still under way.
    if (this.isClosing || this.#mastra.__shuttingDown) return;
    this.#session = new AbortController();
    const ended = runGatewayLoop({
      startSession: startGatewayListener.bind(this.#adapter),
      signal: this.#session.signal,
      log: (level, message, fields) => this.log(level, message, { platform: this.platform, ...fields }),
    });
    this.#sessionsEnded = Promise.all([this.#sessionsEnded, ended]);
  }

  /** End the gateway session without waiting. The adapter can still post. */
  stopGateway(): void {
    this.#session.abort();
  }

  /** Close for good. Settles once nothing is left open, however long that takes. */
  close(): Promise<void> {
    return (this.#closed ??= this.#close());
  }

  async #close(): Promise<void> {
    this.stopGateway();
    // Slack forgets a socket it is still opening when it is disconnected, then opens it anyway.
    // Known limit: when another adapter fails to start, the Chat SDK doesn't say whether this one
    // is still connecting, so a Slack socket opening at that moment can stay open.
    await this.startup;
    await this.#sessionsEnded;
    if (this.#opened) await this.#disconnect();
    if (this.#all.get(this.#adapter) === this) this.#all.delete(this.#adapter);
  }

  async #disconnect(): Promise<void> {
    const disconnect = async () => {
      try {
        await this.#adapter.disconnect?.();
      } catch (error) {
        this.log('warn', 'Failed to disconnect', { platform: this.platform, error });
      }
    };
    const disconnected = disconnect();
    // Slack waits up to 30s for the server to confirm, and forgets whichever socket it has by
    // then, which could be the next one. Asking again makes it drop the old socket at once.
    if (!(await settlesWithin(disconnected, DISCONNECT_RETRY_MS))) await disconnect();
    await disconnected;
  }
}

/** Whether `promise` settles in time. Never rejects, and leaves the promise running when it does not. */
export async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = promise.then(
    () => true,
    () => true,
  );
  const timedOut = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([settled, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
