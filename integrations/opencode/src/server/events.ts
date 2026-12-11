import { SUBSCRIBED_TYPES } from '../host/events.js';
import type { EventContext, EventOf, SubscribedType } from '../host/events.js';
import type { EventHandler, RuntimeEvents } from './contracts.js';
import { warn } from './log.js';

/** Event ids remembered for dedupe across a handover. */
const MEMORY = 1024;
/** Delay before resubscribing after a stream ends while its location is still attached. */
const RETRY_MS = 1000;
/**
 * How long one event's handler may hold its session's queue. A handler that never settles would
 * otherwise block every later event of that session; after this the queue moves on and the
 * handler keeps running unattended. Long enough for a clear that waits on engine work (5 s) and
 * for a revert read.
 */
export const HANDLER_TIMEOUT_MS = 30_000;

/**
 * Runs one handler, logging its failure, and settles after at most {@link HANDLER_TIMEOUT_MS} with
 * a warning naming the event type and the handler key. Never rejects.
 */
async function runHandler(event: { type: string }, key: string, entry: Entry): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      warn(`The ${key} handler of ${event.type} did not finish within ${HANDLER_TIMEOUT_MS} ms; moving on`);
      resolve();
    }, HANDLER_TIMEOUT_MS);
    timer.unref?.();
  });
  const handled = Promise.resolve()
    .then(() => entry.handler(event as never))
    .catch((error: unknown) => warn(`The ${key} handler of ${event.type} failed`, error));
  try {
    await Promise.race([handled, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** The process-wide subscriber, with the location bookkeeping only the runtime uses. */
export interface EventHub extends RuntimeEvents {
  /**
   * Adds a live location context. The oldest one owns the subscription. Returns the detach
   * function for the location's cleanup; detaching the owner hands the subscription to the next
   * live context.
   */
  attach(context: EventContext): () => void;
  /** Ends the subscription for good; later attaches subscribe nothing. */
  close(): void;
}

type SubscribedEvent = EventOf<SubscribedType>;

/** One registration; an object so a removal finds its own entry even if the handler repeats. */
interface Entry {
  handler: EventHandler<SubscribedType>;
}

/**
 * Creates the one event subscriber of the process. Every location's `ctx.event.subscribe` sees
 * every event (see src/host/events.ts), so the hub reads one stream and dispatches each event id
 * once. Pattern from opencode-super-sessions (src/server/events.ts).
 */
export function createEventHub(): EventHub {
  const live: EventContext[] = [];
  // Per type, per key, the registrations in order; the newest one of each key runs.
  const handlers = new Map<SubscribedType, Map<string, Entry[]>>();
  const seen = new Set<string>();
  /** Per session, the end of its queued handling. */
  const tails = new Map<string, Promise<void>>();
  let owner: { context: EventContext; abort: AbortController } | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  /** Records an id and reports whether it was new, evicting the oldest ids past the limit. */
  const first = (id: string) => {
    if (seen.has(id)) return false;
    seen.add(id);
    // Sets iterate in insertion order, so the first values are the oldest ids.
    for (const old of seen) {
      if (seen.size <= MEMORY) break;
      seen.delete(old);
    }
    return true;
  };

  /**
   * Runs the newest handler of every key for the event's type, isolating failures. Events of one
   * session are handled in arrival order: a `session.revert.committed` handler must not start
   * while the `session.revert.staged` handler before it still awaits a read. Different sessions
   * run concurrently, and the stream never waits, so a slow handler (an engine waiting on
   * buffering) stalls only its own session, for at most {@link HANDLER_TIMEOUT_MS}.
   * `session.execution.interrupted` is the exception: it runs at once, outside the queue.
   */
  const dispatch = (event: SubscribedEvent) => {
    const entries = [...(handlers.get(event.type)?.entries() ?? [])].flatMap(([key, stack]) => {
      const entry = stack.at(-1);
      return entry ? [{ key, entry }] : [];
    });
    if (entries.length === 0) return;
    /** Runs every handler of the event together; never rejects. */
    const runAll = () => Promise.all(entries.map(({ key, entry }) => runHandler(event, key, entry))).then(() => {});
    // An interrupt has to reach the abort controller while the turn it stops still runs, and that
    // turn may be what an earlier event's handler of this session is waiting on. Aborting is
    // idempotent, so it skips the queue.
    if (event.type === 'session.execution.interrupted') {
      void runAll();
      return;
    }
    const sessionID = event.data.sessionID;
    const previous = tails.get(sessionID) ?? Promise.resolve();
    // `previous` never rejects: each handler's failure is caught in `runHandler`.
    const next = previous.then(runAll);
    tails.set(sessionID, next);
    // Dropped once the session has nothing queued, so the map holds only busy sessions.
    void next.then(() => {
      if (tails.get(sessionID) === next) tails.delete(sessionID);
    });
  };

  /** Reads the owner's stream until it ends or ownership moves. */
  const consume = async (context: EventContext, signal: AbortSignal) => {
    for await (const event of context.event.subscribe({ types: SUBSCRIBED_TYPES, signal })) {
      if (signal.aborted) break;
      // A handover resubscribes on another location's stream, which may deliver an event the
      // previous stream already did. Event ids are global, so the seen set catches it.
      if (!first(event.id)) continue;
      dispatch(event);
    }
  };

  /** Stops the current stream, so `start` can open one on another owner. */
  const stop = () => {
    owner?.abort.abort();
    owner = undefined;
  };

  /** Subscribes on the oldest live context when nobody owns the stream. */
  const start = () => {
    if (closed || owner !== undefined) return;
    const context = live[0];
    if (context === undefined) return;
    const abort = new AbortController();
    owner = { context, abort };
    consume(context, abort.signal)
      .catch((error: unknown) => {
        if (!abort.signal.aborted) warn('The event stream failed', error);
      })
      .finally(() => {
        if (owner?.abort !== abort) return;
        owner = undefined;
        if (abort.signal.aborted) return;
        // The stream ended on its own, for example during a host reload. The delay avoids a
        // tight loop while the context keeps failing until its location detaches.
        retry ??= setTimeout(() => {
          retry = undefined;
          start();
        }, RETRY_MS);
        retry.unref?.();
      });
  };

  return {
    /** See {@link RuntimeEvents.on}. */
    on(type, key, handler) {
      const byKey = handlers.get(type) ?? new Map<string, Entry[]>();
      handlers.set(type, byKey);
      const stack = byKey.get(key) ?? [];
      byKey.set(key, stack);
      // Safe widening: dispatch looks handlers up by the event's type, so only events of `type`
      // ever reach this one.
      const entry: Entry = { handler: handler as unknown as EventHandler<SubscribedType> };
      stack.push(entry);
      return () => {
        const index = stack.indexOf(entry);
        if (index !== -1) stack.splice(index, 1);
        if (stack.length === 0 && byKey.get(key) === stack) byKey.delete(key);
      };
    },
    /** See {@link EventHub.attach}. */
    attach(context) {
      if (closed) return () => {};
      live.push(context);
      start();
      return () => {
        const index = live.indexOf(context);
        if (index !== -1) live.splice(index, 1);
        if (owner?.context !== context) return;
        stop();
        start();
      };
    },
    /** See {@link EventHub.close}. */
    close() {
      closed = true;
      live.length = 0;
      clearTimeout(retry);
      retry = undefined;
      stop();
    },
  };
}
