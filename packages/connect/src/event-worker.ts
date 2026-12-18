import type { IMastraLogger } from '@mastra/core/logger';
import type { Mastra } from '@mastra/core/mastra';
import { MastraWorker } from '@mastra/core/worker';
import type { WorkerStopOptions } from '@mastra/core/worker';

import { ConnectClient } from './connect-client.js';
import { MastraConnectError } from './errors.js';
import type { ConnectEventFilter, FilteredConnectEvent } from './event-filter.js';
import { ConnectEvents } from './events.js';
import type {
  ConnectEvent,
  ConnectEventProvider,
  ConnectEventsOptions,
  ConnectEventType,
  EventCursor,
  EventCursorStore,
} from './events.js';

/** What a handler gets for each event. */
export interface ConnectEventHandlerContext<E> {
  /** The event. */
  event: E;
  /** The Mastra the worker runs on, to start workflows or call agents. */
  mastra: Mastra;
  /** Mastra's logger. */
  logger: IMastraLogger;
  /**
   * A client for the project's connections, built from the worker's options.
   * When the event's connection belongs to an end user, it's scoped to the
   * event's `resourceId`, so it acts as that user.
   */
  connect: ConnectClient;
}

/** Handles one event. A handler that throws is retried, then logged and skipped. */
export type ConnectEventHandler<E> = (context: ConnectEventHandlerContext<E>) => void | Promise<void>;

type HandlerFor<F extends ConnectEventFilter, U extends boolean> = ConnectEventHandler<FilteredConnectEvent<F, U>>;

/**
 * One provider's handlers: a function for every event of the provider, or an
 * object with a function per event type. A provider with typed payloads only
 * gets the event types Connect has types for, and only listed event types can
 * be keys.
 */
export type ConnectEventProviderHandlers<P extends string, U extends boolean = false> = P extends ConnectEventProvider
  ? HandlerFor<{ [K in P]: true }, U> | { [E in ConnectEventType<P>]?: HandlerFor<{ [K in P]: readonly [E] }, U> }
  : HandlerFor<{ [K in P]: true }, U> | { [eventType: string]: HandlerFor<{ [K in P]: true }, U> };

/** Handlers keyed by provider, such as `github` or `linear`. */
export type ConnectEventHandlers<H = Record<string, unknown>, U extends boolean = false> = {
  [P in keyof H & string]: ConnectEventProviderHandlers<P, U>;
};

/** How a failing handler is retried. */
export interface ConnectEventRetry {
  /** Times a handler is called for one event before it's logged and skipped. Defaults to 3. */
  attempts?: number;
  /**
   * Delay before the first retry, in milliseconds, doubling for each one after. Defaults to 1000.
   * A delay is capped at 2,147,483,647 ms (about 24.8 days), the longest Node's timers support.
   */
  delayMs?: number;
}

export interface ConnectEventWorkerOptions<U extends boolean = false> extends Omit<
  ConnectEventsOptions<undefined, U>,
  'events' | 'signal'
> {
  /** Per-request timeout for `connect`, in milliseconds. Defaults to 15000. */
  timeoutMs?: number;
  /** How a failing handler is retried. */
  retry?: ConnectEventRetry;
  /**
   * Called when the events service rejects the worker's cursor and no `onGap`
   * fallback can resume it, so the worker starts again at the newest event.
   * The events since the cursor are missed: reconcile what they would have changed.
   */
  onCursorRejected?(): void | Promise<void>;
}

type AnyHandler = ConnectEventHandler<ConnectEvent>;

/** Events read ahead of their handlers, across all connections, before the worker waits for one to finish. */
const MAX_PENDING_EVENTS = 100;
const DEFAULT_RETRY_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const DEFAULT_RESUBSCRIBE_DELAY_MS = 1_000;
const DEFAULT_MAX_RESUBSCRIBE_DELAY_MS = 30_000;

/**
 * Runs handlers concurrently across connections and in order within one. The
 * subscription saves an event when the next one is read, which here can be
 * before earlier events are handled, so each save is held back until every
 * event read before it has been handled. A restart then never skips an event
 * that was still being handled.
 *
 * @internal Exported for tests.
 */
export class Dispatcher {
  readonly #store: EventCursorStore;
  readonly #logger: IMastraLogger;
  /** The last handler queued for each connection. */
  readonly #tails = new Map<string, Promise<void>>();
  /** Read order of the events not handled yet. */
  readonly #pending = new Set<number>();
  #read = 0;
  /**
   * Saves waiting on events read before them, oldest first. Each one but the
   * last has an unhandled event read between it and the next, so there are at
   * most one more than the pending events.
   */
  #saves: Array<{ cursor: EventCursor; read: number }> = [];
  #saving: Promise<void> = Promise.resolve();
  #waiters: Array<() => void> = [];

  constructor(store: EventCursorStore, logger: IMastraLogger) {
    this.#store = store;
    this.#logger = logger;
  }

  /** The store to give the subscription. */
  get cursorStore(): EventCursorStore {
    const store = this.#store;
    return {
      load: () => store.load(),
      save: cursor => {
        this.#saves.push({ cursor, read: this.#read });
        this.#flush();
      },
    };
  }

  /** How many saves are held back. */
  get heldSaves(): number {
    return this.#saves.length;
  }

  /** Whether an event read in `[from, to)` is still being handled. */
  #pendingIn(from: number, to: number): boolean {
    for (const pending of this.#pending) if (pending >= from && pending < to) return true;
    return false;
  }

  /**
   * Queues `handle` behind the connection's earlier events. Waits while too
   * many events are pending, and gives up without queueing it once `signal`
   * aborts. An event given up on, or whose `handle` resolves `false`, stays
   * unhandled, so the cursor is never saved past it.
   */
  async dispatch(connectionId: string, handle: () => Promise<boolean | void>, signal?: AbortSignal): Promise<void> {
    while (this.#pending.size >= MAX_PENDING_EVENTS) {
      // Events left unhandled by a stop stay pending, so only the abort can end this wait.
      if (signal?.aborted) {
        // The subscription saves this event once dispatch returns; holding it pending keeps that save back.
        this.#pending.add(this.#read++);
        return;
      }
      await new Promise<void>(resolve => {
        const wake = () => {
          signal?.removeEventListener('abort', wake);
          resolve();
        };
        this.#waiters.push(wake);
        signal?.addEventListener('abort', wake, { once: true });
      });
    }
    const order = this.#read++;
    this.#pending.add(order);
    const done: Promise<void> = (this.#tails.get(connectionId) ?? Promise.resolve()).then(handle).then(handled => {
      if (handled !== false) this.#pending.delete(order);
      if (this.#tails.get(connectionId) === done) this.#tails.delete(connectionId);
      for (const wake of this.#waiters.splice(0)) wake();
      this.#flush();
    });
    this.#tails.set(connectionId, done);
  }

  /** Waits for every queued handler, then for the cursor saves they released. */
  async drain(): Promise<void> {
    while (this.#tails.size > 0) await Promise.all(this.#tails.values());
    await this.#saving;
  }

  /** Writes the newest save whose earlier events have all been handled, and drops the saves it covers. */
  #flush(): void {
    const store = this.#store;
    const unhandled = this.#pending.size > 0 ? Math.min(...this.#pending) : this.#read;
    let ready = -1;
    while (ready + 1 < this.#saves.length && this.#saves[ready + 1]!.read <= unhandled) ready++;
    if (ready >= 0) {
      const { cursor } = this.#saves[ready]!;
      this.#saves = this.#saves.slice(ready + 1);
      this.#saving = this.#saving
        .then(() => store.save(cursor))
        .catch(error => this.#logger.error('Connect event worker could not save its cursor', { error }));
    }
    // A held save is covered by the next one when no unhandled event was read between them: both become safe together.
    this.#saves = this.#saves.filter(
      (save, i, saves) => i === saves.length - 1 || this.#pendingIn(save.read, saves[i + 1]!.read),
    );
  }
}

/**
 * Handles provider events on a project's Connect connections. Pass it to
 * `new Mastra({ workers: [...] })`; it subscribes when Mastra starts its
 * workers, and only to the providers and event types it has handlers for.
 *
 * Events from different connections are handled concurrently, and one
 * connection's events one at a time, in order. Delivery is at least once:
 * the cursor moves past an event once it and every event before it have been
 * handled, so a handler can see an event again after a restart. A failing
 * handler is retried (`retry`), then logged and skipped. When the
 * subscription ends, for example because the events service refused the
 * token, the worker logs it and subscribes again, backing off, from the last
 * event it handled.
 *
 * The cursor is kept in memory, so each process reads every event and a
 * restarted one starts at the newest. Give `cursorStore` to resume across
 * restarts; a store is one process's cursor, so don't share one between
 * processes.
 *
 * @example
 * ```ts
 * const connectEvents = new ConnectEventWorker({
 *   linear: {
 *     'Issue.create': async ({ event, mastra }) => {
 *       // A run id from the delivery id, so a redelivered webhook doesn't start a second run.
 *       const run = await mastra.getWorkflow('triageIssue').createRun({
 *         runId: `linear:${event.sourceEventId ?? event.id}`,
 *         resourceId: event.resourceId,
 *       });
 *       if (run.workflowRunStatus === 'pending') {
 *         await run.startAsync({ inputData: { issueId: event.payload.data.id } });
 *       }
 *     },
 *   },
 * });
 *
 * export const mastra = new Mastra({ workflows: { triageIssue }, workers: [connectEvents] });
 * ```
 */
export class ConnectEventWorker<const H = Record<string, unknown>, U extends boolean = false> extends MastraWorker {
  readonly name = 'connect-events';

  readonly #handlers: Record<string, AnyHandler | Record<string, AnyHandler>>;
  readonly #options: ConnectEventWorkerOptions<U>;
  /**
   * Where the next subscription resumes, kept across subscriptions: the last event that it and every
   * event before it were handled, else the cursor loaded from `cursorStore`, else the first stream's start.
   */
  #cursor?: EventCursor;
  /** Set once the service rejected the stored cursor: start at the newest event instead of loading it again. */
  #atTail = false;
  #abort?: AbortController;
  /** The signal of the newest run started, kept after it stops so no older run regains the cursor. */
  #latest?: AbortSignal;
  #delivery?: Promise<void>;
  /** Cursor writes to `cursorStore`, in order across runs, so a stopped run's write never lands after a newer run's. */
  #storeWrites: Promise<unknown> = Promise.resolve();

  constructor(handlers: ConnectEventHandlers<H, U>, options: ConnectEventWorkerOptions<U> = {}) {
    super();
    const { attempts, delayMs } = options.retry ?? {};
    if (attempts !== undefined && !(Number.isInteger(attempts) && attempts >= 1)) {
      throw new MastraConnectError('invalid_options', 'retry.attempts must be a whole number of 1 or more.');
    }
    if (delayMs !== undefined && !(Number.isFinite(delayMs) && delayMs >= 0)) {
      throw new MastraConnectError('invalid_options', 'retry.delayMs must be a finite number of 0 or more.');
    }
    this.#handlers = handlers as Record<string, AnyHandler | Record<string, AnyHandler>>;
    this.#options = options;
  }

  get isRunning(): boolean {
    return this.#abort !== undefined;
  }

  /** Subscribes to the project's Connect events. Called when Mastra starts its workers. */
  async start(): Promise<void> {
    if (this.#abort) return;
    const mastra = this.mastra;
    if (!mastra) {
      console.error('Connect event worker is not registered on a Mastra, so it is not listening');
      return;
    }
    const events = this.#filter();
    if (Object.keys(events).length === 0) return;

    const logger = mastra.getLogger();
    let connect: ConnectClient;
    try {
      connect = new ConnectClient(this.#options);
      // Checks the options up front, so a missing token is logged once rather than retried.
      new ConnectEvents<ConnectEventFilter, boolean>({ ...this.#options, events }).close();
    } catch (error) {
      logger.error('Connect event worker could not subscribe', { error });
      return;
    }
    const abort = new AbortController();
    this.#abort = abort;
    this.#latest = abort.signal;
    this.#delivery = this.#run(events, { mastra, logger, connect }, abort.signal);
  }

  /** Ends the subscription and waits for the events being handled, up to `drainTimeout` ms. */
  async stop(options?: WorkerStopOptions): Promise<void> {
    const abort = this.#abort;
    const delivery = this.#delivery;
    this.#abort = undefined;
    this.#delivery = undefined;
    abort?.abort();
    if (!delivery) return;
    if (options?.drainTimeout === undefined) return delivery;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([delivery, new Promise<void>(resolve => (timer = setTimeout(resolve, options.drainTimeout)))]);
    clearTimeout(timer);
  }

  /** The events the handlers ask for: every event of a provider with a function, or the listed event types. */
  #filter(): ConnectEventFilter {
    const filter: Record<string, true | string[]> = {};
    for (const [provider, handlers] of Object.entries(this.#handlers)) {
      if (typeof handlers === 'function') filter[provider] = true;
      else if (handlers) filter[provider] = Object.keys(handlers).filter(type => typeof handlers[type] === 'function');
    }
    return filter as ConnectEventFilter;
  }

  #handler(event: ConnectEvent): AnyHandler | undefined {
    // The subscription only delivers events a handler asked for.
    const handlers = this.#handlers[event.provider];
    return typeof handlers === 'function' ? handlers : handlers?.[event.eventType];
  }

  /**
   * Calls the event's handler, retrying it. Resolves `false` when the worker
   * stopped before the handler succeeded, so the event stays unhandled.
   */
  async #handle(
    event: ConnectEvent,
    context: Omit<ConnectEventHandlerContext<ConnectEvent>, 'event'>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const handler = this.#handler(event);
    if (!handler) return true;
    // Queued behind an event a stop left unhandled: leave this one unhandled too.
    if (signal.aborted) return false;
    const connect = event.resourceId ? context.connect.withResource(event.resourceId) : context.connect;
    const attempts = this.#options.retry?.attempts ?? DEFAULT_RETRY_ATTEMPTS;
    const delayMs = this.#options.retry?.delayMs ?? DEFAULT_RETRY_DELAY_MS;
    const about = { eventId: event.id, provider: event.provider, eventType: event.eventType };
    for (let attempt = 1; ; attempt++) {
      try {
        await handler({ ...context, connect, event });
        return true;
      } catch (error) {
        // One failing event must not end the subscription.
        if (attempt >= attempts) {
          context.logger.error('Connect event handler failed; skipping the event', { error, ...about, attempt });
          return true;
        }
        context.logger.warn('Connect event handler failed; retrying', { error, ...about, attempt });
        await sleep(delayMs === 0 ? 0 : delayMs * 2 ** (attempt - 1), signal);
        if (signal.aborted) return false;
      }
    }
  }

  /** Subscribes, and subscribes again whenever the subscription ends, until the worker stops. */
  async #run(
    events: ConnectEventFilter,
    context: Omit<ConnectEventHandlerContext<ConnectEvent>, 'event'>,
    signal: AbortSignal,
  ): Promise<void> {
    const { logger } = context;
    const base = this.#options.reconnectDelayMs ?? DEFAULT_RESUBSCRIBE_DELAY_MS;
    const max = this.#options.maxReconnectDelayMs ?? DEFAULT_MAX_RESUBSCRIBE_DELAY_MS;
    let failures = 0;
    while (!signal.aborted) {
      let loaded: EventCursor | undefined;
      const dispatcher = new Dispatcher(
        this.#cursorStore(signal, cursor => (loaded = cursor)),
        logger,
      );
      let read = false;
      try {
        // `after` and `afterTimestamp` only place the first subscription; later ones resume from the cursor.
        const resume = this.#cursor || this.#atTail ? { after: undefined, afterTimestamp: undefined } : {};
        const subscription = new ConnectEvents<ConnectEventFilter, boolean>({
          ...this.#options,
          ...resume,
          cursorStore: dispatcher.cursorStore,
          events,
          signal,
        });
        // With no cursor to resume from, the stream's start is the safe place to resume from, so a quiet
        // subscription that ends doesn't make the next one start at the newest event and skip any. A loaded
        // cursor is kept instead: it holds the timestamp a rejected id falls back to, and it is where to
        // resume when the stream started after a rejected id and `onGap` has not resynced the gap yet.
        subscription.ready.then(
          eventId => {
            if (eventId && !this.#cursor && this.#owns(signal)) {
              // Only kept once the stream started, so a store that returned an invalid cursor is read again.
              this.#cursor = loaded ?? { eventId };
              this.#atTail = false;
            }
          },
          () => {},
        );
        for await (const event of subscription as AsyncIterable<ConnectEvent>) {
          read = true;
          await dispatcher.dispatch(event.connectionId, () => this.#handle(event, context, signal), signal);
        }
      } catch (error) {
        if (!signal.aborted) {
          if (read) failures = 0;
          const retryInMs = Math.min(max, base * 2 ** Math.min(failures++, 20));
          logger.error('Connect event worker subscription ended; subscribing again', { error, retryInMs });
          await dispatcher.drain();
          if (error instanceof MastraConnectError && error.code === 'invalid_cursor' && this.#owns(signal)) {
            // Nothing to resume from: start at the newest event. Events since the rejected cursor are missed.
            // Cleared after the drain, since a save it releases can be the rejected cursor.
            this.#cursor = undefined;
            this.#atTail = true;
            try {
              await this.#options.onCursorRejected?.();
            } catch (hookError) {
              logger.error('Connect event worker onCursorRejected failed', { error: hookError });
            }
          }
          await sleep(retryInMs, signal);
          continue;
        }
      } finally {
        await dispatcher.drain();
      }
    }
  }

  /**
   * Whether the run with `signal` may change the cursor: only the newest run started, even after
   * it stops, so an older run never moves or clears a newer run's cursor.
   */
  #owns(signal: AbortSignal): boolean {
    return signal === this.#latest;
  }

  /** The cursor kept in memory, backed by `cursorStore` when given. */
  #cursorStore(signal: AbortSignal, onLoad: (cursor: EventCursor) => void): EventCursorStore {
    const store = this.#options.cursorStore;
    return {
      load: async () => {
        if (this.#cursor) return this.#cursor;
        if (this.#atTail || !store) return null;
        await this.#storeWrites;
        const stored = await store.load();
        if (stored) onLoad(stored);
        return stored;
      },
      // A stopped run's save is dropped once a newer run started: that run resumed from before it, so nothing is skipped.
      save: async cursor => {
        if (!this.#owns(signal)) return;
        this.#cursor = cursor;
        this.#atTail = false;
        const write = this.#storeWrites.then(() => (this.#owns(signal) ? store?.save(cursor) : undefined));
        this.#storeWrites = write.catch(() => {});
        await write;
      },
    };
  }
}

/** The longest delay Node's timers support; a longer one fires after 1 ms instead. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, Math.min(ms, MAX_TIMER_DELAY_MS));
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
