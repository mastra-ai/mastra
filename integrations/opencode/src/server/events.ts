import type { OpenCodeEvent } from '@opencode/client';
import type { Plugin } from '@opencode/plugin';
import { warn } from './log.js';

// Space events never reach plugins (packages/plugin/src/promise/event.ts).
type EventType = Exclude<OpenCodeEvent['type'], 'server.connected' | `experimental.space.${string}`>;

type EventOf<Type extends EventType> = Extract<OpenCodeEvent, { type: Type }>;

/**
 * Subscribed from the start, so a handler registered later misses nothing while a stream reopens.
 * The revert boundary is read on `staged`: rows are gone by `committed` (packages/core/src/session/revert.ts).
 */
const SUBSCRIBED_TYPES = [
  'session.deleted',
  'session.execution.interrupted',
  'session.revert.staged',
  'session.revert.cleared',
  'session.revert.committed',
  'session.compaction.ended',
  'session.compaction.failed',
] as const;

type SubscribedType = (typeof SUBSCRIBED_TYPES)[number];

// Every location's subscription receives every event of the server, with global ids
// (packages/plugin/src/promise/adapter.ts), so the plugin keeps one subscription per process.
export type EventContext = Pick<Plugin.Context, 'event'>;

type EventHandler<Type extends SubscribedType> = (event: EventOf<Type>) => Promise<void> | void;

export interface RuntimeEvents {
  /**
   * Only the newest handler of each `key` runs, so an event is handled once however many
   * locations registered it; the removal lets an older location's handler take over.
   * Events of one session run in arrival order, except `session.execution.interrupted`, which runs
   * at once; keys run concurrently. A handler has 30 s before the queue moves on, so it must not
   * take the session mutex unless it can wait for a whole turn.
   */
  on<Type extends SubscribedType>(type: Type, key: string, handler: EventHandler<Type>): () => void;
}

/** Event ids remembered for dedupe across a handover. */
const MEMORY = 1024;
const RETRY_MS = 1000;
/**
 * How long one handler may hold its session's queue before the queue moves on without it. Long
 * enough for a clear that waits on engine work (5 s) and for a revert read.
 */
export const HANDLER_TIMEOUT_MS = 30_000;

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

interface EventHub extends RuntimeEvents {
  /** The oldest live context owns the subscription; detaching it hands the stream to the next. */
  attach(context: EventContext): () => void;
  close(): void;
}

type SubscribedEvent = EventOf<SubscribedType>;

// An object, so a removal finds its own entry even if the same handler is registered twice.
interface Entry {
  handler: EventHandler<SubscribedType>;
}

/** The one event subscriber of the process: it reads one stream and dispatches each event id once. */
export function createEventHub(): EventHub {
  const live: EventContext[] = [];
  const handlers = new Map<SubscribedType, Map<string, Entry[]>>();
  const seen = new Set<string>();
  const tails = new Map<string, Promise<void>>();
  let owner: { context: EventContext; abort: AbortController } | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const first = (id: string) => {
    if (seen.has(id)) return false;
    seen.add(id);
    for (const old of seen) {
      if (seen.size <= MEMORY) break;
      seen.delete(old);
    }
    return true;
  };

  // Per session in arrival order: a revert commit must not start while the staged revert before it
  // still reads rows. Sessions run concurrently, and the stream never waits.
  const dispatch = (event: SubscribedEvent) => {
    const entries = [...(handlers.get(event.type)?.entries() ?? [])].flatMap(([key, stack]) => {
      const entry = stack.at(-1);
      return entry ? [{ key, entry }] : [];
    });
    if (entries.length === 0) return;
    const runAll = () => Promise.all(entries.map(({ key, entry }) => runHandler(event, key, entry))).then(() => {});
    // An interrupt must reach the turn an earlier handler may be waiting on; aborting is idempotent.
    if (event.type === 'session.execution.interrupted') {
      void runAll();
      return;
    }
    const sessionID = event.data.sessionID;
    const previous = tails.get(sessionID) ?? Promise.resolve();
    const next = previous.then(runAll);
    tails.set(sessionID, next);
    void next.then(() => {
      if (tails.get(sessionID) === next) tails.delete(sessionID);
    });
  };

  const consume = async (context: EventContext, signal: AbortSignal) => {
    for await (const event of context.event.subscribe({ types: SUBSCRIBED_TYPES, signal })) {
      if (signal.aborted) break;
      // After a handover the new stream may repeat events; ids are global.
      if (!first(event.id)) continue;
      dispatch(event);
    }
  };

  const stop = () => {
    owner?.abort.abort();
    owner = undefined;
  };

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
        // The stream ended on its own (a host reload); the delay avoids a tight retry loop.
        retry ??= setTimeout(() => {
          retry = undefined;
          start();
        }, RETRY_MS);
        retry.unref?.();
      });
  };

  return {
    on(type, key, handler) {
      const byKey = handlers.get(type) ?? new Map<string, Entry[]>();
      handlers.set(type, byKey);
      const stack = byKey.get(key) ?? [];
      byKey.set(key, stack);
      // Safe: dispatch looks handlers up by the event's type.
      const entry: Entry = { handler: handler as unknown as EventHandler<SubscribedType> };
      stack.push(entry);
      return () => {
        const index = stack.indexOf(entry);
        if (index !== -1) stack.splice(index, 1);
        if (stack.length === 0 && byKey.get(key) === stack) byKey.delete(key);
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
