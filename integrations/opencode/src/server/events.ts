import type { EventContext, EventType } from '../host/events.js';
import type { RuntimeEvents } from './contracts.js';
import { warn } from './log.js';

/** Event ids remembered for dedupe across a handover. */
const MEMORY = 1024;
/** Delay before resubscribing after a stream ends while its location is still attached. */
const RETRY_MS = 1000;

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

type AnyHandler = (event: { id: string; type: string }) => Promise<void> | void;

/**
 * Creates the one event subscriber of the process. Every location's `ctx.event.subscribe` sees
 * every event (see src/host/events.ts), so the hub reads one stream and dispatches each event id
 * once. Pattern from opencode-super-sessions (src/server/events.ts).
 */
export function createEventHub(): EventHub {
  const live: EventContext[] = [];
  const handlers = new Map<string, Set<AnyHandler>>();
  const seen = new Set<string>();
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

  /** Runs every handler of the event's type without letting one failure reach the stream. */
  const dispatch = (event: { id: string; type: string }) => {
    for (const handler of handlers.get(event.type) ?? []) {
      // Not awaited: a slow handler (an engine waiting on buffering) must not stall later events.
      Promise.resolve()
        .then(() => handler(event))
        .catch((error: unknown) => warn(`Handling ${event.type} failed`, error));
    }
  };

  /** Reads the owner's stream until it ends or ownership moves. */
  const consume = async (context: EventContext, signal: AbortSignal) => {
    const types = [...handlers.keys()] as EventType[];
    for await (const event of context.event.subscribe({ types, signal })) {
      if (signal.aborted) break;
      // A resubscription may deliver an event the previous stream already did.
      if (!first(event.id)) continue;
      dispatch(event);
    }
  };

  /** Stops the current stream, so `start` can open one with the current types or owner. */
  const stop = () => {
    owner?.abort.abort();
    owner = undefined;
  };

  /** Subscribes on the oldest live context when nobody owns the stream and a handler exists. */
  const start = () => {
    if (closed || owner !== undefined || handlers.size === 0) return;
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
    on(type, handler) {
      const set = handlers.get(type) ?? new Set();
      const added = !handlers.has(type);
      // Safe widening: dispatch looks handlers up by the event's type, so only events of `type`
      // ever reach this one.
      const stored = handler as unknown as AnyHandler;
      set.add(stored);
      handlers.set(type, set);
      // The stream filters by type, so a new type needs a new subscription. Dedupe covers events
      // both streams deliver.
      if (added) {
        stop();
        start();
      }
      return () => {
        set.delete(stored);
        if (set.size === 0) handlers.delete(type);
      };
    },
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
    close() {
      closed = true;
      live.length = 0;
      clearTimeout(retry);
      retry = undefined;
      stop();
    },
  };
}
