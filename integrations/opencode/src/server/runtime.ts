import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MemoryStorage } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import { optionThresholds, PRESET } from '../config.js';
import type { Options, Thresholds } from '../config.js';
import { buildId } from '../host/build.js';
import { databasePath, databaseUrl } from '../host/files.js';
import type { Mirror, Mutex, Runtime, RuntimeFactories, SessionState } from './contracts.js';
import { createEventHub } from './events.js';
import { warn, warnOnce } from './log.js';

/** How long `dispose` waits for background engine work before closing the database anyway. */
const SETTLE_TIMEOUT_MS = 10_000;
/** How long `clearSession` waits for the session's background engine work before clearing. */
const CLEAR_SETTLE_TIMEOUT_MS = 5_000;

/** One location's place in the runtime, reserved before its setup awaits anything. */
export interface Connection {
  /** Records the modules the location registered, once registration finished. */
  registered(modules: readonly string[]): void;
  /**
   * Removes the location. Removing the last location disposes the runtime, so a host shutdown
   * closes the database.
   */
  disconnect(): Promise<void>;
}

/** The runtime with the parts only `src/index.ts` uses. */
export interface ProcessRuntime extends Runtime {
  /**
   * Resolves once the database is open and its tables exist. Rejects when it cannot open, or
   * when the runtime is disposed.
   */
  ready(): Promise<void>;
  /**
   * Adds a location: its context serves events and sessions. Called before the location's setup
   * awaits anything, so another location leaving meanwhile cannot dispose the runtime under it.
   */
  connect(ctx: Plugin.Context): Connection;
  /** Whether {@link Runtime.dispose} ran. */
  readonly disposed: boolean;
}

interface Shared {
  /** Unset after the runtime disposed itself; the next location creates a new one. */
  runtime?: ProcessRuntime;
  options: Options;
  build: string;
  /** Builds a newer one took the runtime from. Kept across disposal so they never take it back. */
  retired: Set<string>;
  /** The last runtime's dispose, which a new runtime waits for before opening the database. */
  closing: Promise<void>;
}

// OpenCode evaluates a local plugin module once per location, with a fresh `__opencode_reload`
// query (packages/plugin/src/source.node.ts; probe S5 in test/contract/probes.test.ts), so module
// state is not shared between locations and the runtime hangs off a process-wide symbol.
const key = Symbol.for('mastra-om');
const shared = globalThis as typeof globalThis & { [key]?: Shared };
const build = buildId(import.meta.url);

/**
 * Returns the process-wide runtime, creating it on first use. The first location's options win,
 * because the engines and the database are shared and a second configuration cannot apply
 * without a server restart.
 *
 * A runtime from another build is never handed out: its engines may hold state this code cannot
 * read. The first location on a new build disposes the old runtime and replaces it. A retired
 * build never takes the runtime back, since the host may set an old module up again when the new
 * one fails to load in a location; it gets a disposed runtime of its own instead.
 */
export function getRuntime(options: Options, factories: RuntimeFactories): ProcessRuntime {
  const existing = shared[key];
  if (existing?.build === build && existing.runtime && !existing.runtime.disposed) {
    if (!isDeepStrictEqual(existing.options, options)) {
      warnOnce('Another location passed different options. The first options stay in effect until OpenCode restarts.');
    }
    return existing.runtime;
  }
  const retired = new Set(existing?.retired);
  if (retired.has(build)) {
    warnOnce(
      'A newer build of the plugin runs in this process. Locations on this build get no memory until they reload.',
    );
    const runtime = createRuntime(options, factories, Promise.resolve());
    void runtime.dispose();
    return runtime;
  }
  let closing = existing?.closing ?? Promise.resolve();
  if (existing !== undefined && existing.build !== build) {
    retired.add(existing.build);
    if (existing.runtime) closing = existing.runtime.dispose();
  }
  const runtime = createRuntime(options, factories, closing);
  shared[key] = { runtime, options, build, retired, closing };
  return runtime;
}

/** A mutex that also tells whether anything is queued on it. */
interface TrackedMutex extends Mutex {
  /** Tasks queued or running. */
  readonly pending: number;
}

/** A mutex over a promise chain. */
function createMutex(): TrackedMutex {
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  return {
    /** See {@link TrackedMutex.pending}. */
    get pending() {
      return pending;
    },
    /** See {@link Mutex.run}. */
    run(task) {
      pending++;
      const result = tail.then(task, task);
      tail = result.catch(() => {});
      /** Counts the task out once it settled. */
      const done = () => {
        pending--;
      };
      // Registered before the caller can await `result`, so the caller already sees its own task
      // counted out when it resumes.
      void result.then(done, done);
      return result;
    },
  };
}

/** Session state as the runtime keeps it, with a mutex it can ask whether anything is queued. */
type LocalState = SessionState & { mutex: TrackedMutex };

/**
 * Session ids remembered as deleted, so state for them is evicted or never kept. The set drops its
 * oldest id past this size, which bounds it over a long-lived process; a call for a deleted
 * session that arrives more than this many deletions later would keep state again, which no
 * handler does in practice.
 */
const DELETED_MEMORY = 1024;

/** Cache key of the engine for a set of thresholds. */
function engineKey(thresholds: Thresholds): string {
  return `${thresholds.messageTokens}:${thresholds.observationTokens}`;
}

/** Waits for `promise`, giving up after `ms` so a stuck engine cannot hold up a shutdown. */
async function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  try {
    await Promise.race([promise.then(() => {}), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Builds the database, engine cache, session table and subscriber for `options`. `previous` is
 * the dispose of the runtime this one replaces; the database opens only after it, so a reload
 * never holds two clients on the same file.
 */
function createRuntime(options: Options, factories: RuntimeFactories, previous: Promise<void>): ProcessRuntime {
  const events = createEventHub();
  const locations: Plugin.Context[] = [];
  const registered = new Map<string, readonly string[]>();
  const sessions = new Map<string, LocalState>();
  /** Sessions OpenCode deleted, oldest first; their state is evicted once nothing is queued on it. */
  const deleted = new Set<string>();
  const engines = new Map<string, ObservationalMemory>();
  /** The engine key each session last used, to retire engines no session needs. */
  const sessionKeys = new Map<string, string>();
  /** Engines no session uses any more, until their background work ended. */
  const retiring = new Map<ObservationalMemory, Promise<void>>();
  const values = new Map<string, unknown>();
  const defaultKey = engineKey(optionThresholds(options));
  let disposed = false;
  let disposing: Promise<void> | undefined;
  let mirror: Mirror | undefined;

  // One client per process: sessions move between locations, so the database is global like
  // `ctx.storage`. It opens in `ready`, which setup awaits before registering anything.
  let store: LibSQLStore | undefined;
  let memory: MemoryStorage | undefined;
  let opening: Promise<void> | undefined;

  /** Opens the database once; a failure is kept so every location reports the same error. */
  const open = async () => {
    await previous.catch(() => {});
    if (disposed) throw new Error('The memory runtime is disposed');
    const file = databasePath();
    mkdirSync(path.dirname(file), { recursive: true });
    store = new LibSQLStore({ id: 'mastra-om', url: databaseUrl(file) });
    await store.init();
    const domain = await store.getStore('memory');
    if (domain === undefined) throw new Error('The database has no memory store');
    memory = domain;
  };

  /** Retires the engine under `retiredKey` once no session uses it, after its background work ends. */
  const retire = (retiredKey: string) => {
    if (retiredKey === defaultKey) return;
    if ([...sessionKeys.values()].includes(retiredKey)) return;
    const engine = engines.get(retiredKey);
    if (engine === undefined) return;
    engines.delete(retiredKey);
    const settling = engine
      .settled()
      .catch((error: unknown) => warn('A retired engine failed while settling', error))
      .finally(() => retiring.delete(engine));
    retiring.set(engine, settling);
  };

  /** Puts the session's state back to a fresh session's, keeping the object and its mutex. */
  const resetState = (state: LocalState) => {
    state.abort.abort();
    state.abort = new AbortController();
    state.step = 0;
    delete state.lastUserId;
    delete state.floorRetained;
    state.drainedPartKeys.clear();
    state.managed = { value: false };
    delete state.thresholds;
  };

  /**
   * Drops the state of a session OpenCode deleted. Only when nothing is queued on its mutex: a
   * task queued on this object must keep the object, or it would run beside a fresh state with a
   * mutex of its own. After deletion OpenCode calls no hook for the session, so once the mutex is
   * free nothing new reaches the old object.
   */
  const evictIfDeleted = (sessionID: string) => {
    const state = sessions.get(sessionID);
    if (!deleted.has(sessionID) || state === undefined || state.mutex.pending > 0) return;
    sessions.delete(sessionID);
    const previousKey = sessionKeys.get(sessionID);
    sessionKeys.delete(sessionID);
    if (previousKey !== undefined) retire(previousKey);
  };

  // Keyed by `runtime`, apart from the modules' own handlers, and registered before any of them.
  events.on('session.deleted', 'runtime', async event => {
    const { sessionID } = event.data;
    deleted.add(sessionID);
    for (const old of deleted) {
      if (deleted.size <= DELETED_MEMORY) break;
      deleted.delete(old);
    }
    const state = sessions.get(sessionID);
    // Waits for work already queued, such as a turn or the session-end clear, then evicts.
    if (state !== undefined) await state.mutex.run(async () => {});
    evictIfDeleted(sessionID);
  });

  /** Creates the engine for `thresholds` with the Mastra Code preset and the role models. */
  const createEngine = (thresholds: Thresholds) => {
    if (memory === undefined) throw new Error('The memory database is not open yet');
    return new ObservationalMemory({
      ...PRESET,
      storage: memory,
      observation: {
        ...PRESET.observation,
        messageTokens: thresholds.messageTokens,
        model: factories.roleModel('observer', runtime),
      },
      reflection: {
        ...PRESET.reflection,
        observationTokens: thresholds.observationTokens,
        model: factories.roleModel('reflector', runtime),
      },
    });
  };

  /**
   * Removes the session's OM record, mirrored units and stored flags; runs inside the session's
   * mutex. Returns the failures of the steps that failed.
   */
  const clear = async (sessionID: string, state: SessionState | undefined) => {
    // Every step runs even when one fails, so a broken mirror does not leave stored flags.
    const failures: unknown[] = [];
    /** Runs one step, collecting its failure. */
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    };
    state?.abort.abort();
    if (memory !== undefined && !disposed) {
      const engine = runtime.engine(sessionID);
      // A buffered chunk still being written would recreate the record after `clear`. After a
      // threshold change that work may belong to an engine being retired, whose `settled` covers
      // only its own instance, so those engines are waited for too, all in one budget.
      const settling = [engine, ...retiring.keys()].map(candidate =>
        candidate.settled({ threadId: sessionID }).catch(() => {}),
      );
      await withTimeout(Promise.all(settling), CLEAR_SETTLE_TIMEOUT_MS);
      await attempt(() => engine.clear(sessionID));
    }
    await attempt(() => runtime.mirror.clear(sessionID));
    const ctx = runtime.ctxFor(sessionID);
    // Helper sessions carry model requests and hold no observations, so their
    // `helper/<sessionID>/...` keys stay for reuse; the model path removes them with its own cache
    // when the session is deleted.
    if (ctx !== undefined) await attempt(() => ctx.storage.remove(`session/${sessionID}`));
    return failures;
  };

  /** Closes everything; the body of {@link Runtime.dispose}. */
  const shutdown = async () => {
    events.close();
    for (const state of sessions.values()) state.abort.abort();
    const settling = [...engines.values()].map(engine => engine.settled());
    await withTimeout(Promise.allSettled([...settling, ...retiring.values()]), SETTLE_TIMEOUT_MS);
    engines.clear();
    const entry = shared[key];
    // The entry stays, with its build and retired set, so a retired build cannot take over.
    if (entry?.runtime === runtime) delete entry.runtime;
    try {
      await opening;
    } catch {
      // Already reported by the location that awaited `ready`.
    }
    try {
      await store?.close();
    } catch (error) {
      warn('Closing the memory database failed', error);
    }
  };

  const runtime: ProcessRuntime = {
    options,
    events,
    registered,
    status: factories.statusStore(),
    /** See {@link Runtime.mirror}. Lazy because the mirror factory receives the runtime it belongs to. */
    get mirror() {
      mirror ??= factories.mirror(runtime);
      return mirror;
    },
    /** See {@link ProcessRuntime.disposed}. */
    get disposed() {
      return disposed;
    },
    /** See {@link ProcessRuntime.ready}. */
    ready() {
      if (disposed) return Promise.reject(new Error('The memory runtime is disposed'));
      opening ??= open();
      return opening;
    },
    /** See {@link Runtime.shared}. */
    shared<T>(name: string, init: () => T): T {
      if (!values.has(name)) values.set(name, init());
      return values.get(name) as T;
    },
    /** See {@link Runtime.engine}. */
    engine(sessionID) {
      if (disposed) throw new Error('The memory runtime is disposed');
      const thresholds = runtime.session(sessionID).thresholds ?? optionThresholds(options);
      const next = engineKey(thresholds);
      let engine = engines.get(next);
      if (engine === undefined) {
        engine = createEngine(thresholds);
        engines.set(next, engine);
      }
      const previousKey = sessionKeys.get(sessionID);
      sessionKeys.set(sessionID, next);
      if (previousKey !== undefined && previousKey !== next) retire(previousKey);
      return engine;
    },
    /** See {@link Runtime.session}. */
    session(sessionID) {
      const existing = sessions.get(sessionID);
      if (existing !== undefined) return existing;
      const state: LocalState = {
        mutex: createMutex(),
        step: 0,
        drainedPartKeys: new Map(),
        abort: new AbortController(),
        managed: { value: false },
      };
      // A late call for a deleted session (a handler that ran after the eviction) gets working
      // state that is not kept, so nothing for that session lingers until the process exits.
      if (!deleted.has(sessionID)) sessions.set(sessionID, state);
      return state;
    },
    /** See {@link Runtime.ctxFor}. */
    ctxFor(sessionID) {
      const ctx = sessions.get(sessionID)?.ctx;
      // A location that unloaded closed its plugin scope, which owns everything registered and
      // opened through its context (`fromPromise` in packages/plugin/src/promise/adapter.ts), so
      // only live locations' contexts are handed out.
      return ctx !== undefined && locations.includes(ctx) ? ctx : locations[0];
    },
    /** See {@link Runtime.attach}. */
    attach(sessionID, onProgress) {
      return factories.attach(runtime, sessionID, onProgress);
    },
    /** See {@link Runtime.clearSession}. */
    async clearSession(sessionID) {
      const state = runtime.session(sessionID) as LocalState;
      // Inside the mutex so a running turn finishes before its session is cleared under it. The
      // state is reset in place, never replaced: a task already queued on this mutex keeps working
      // on the same object as every later caller, so two turns never run side by side.
      const failures = await state.mutex.run(async () => {
        const result = await clear(sessionID, state);
        resetState(state);
        const previousKey = sessionKeys.get(sessionID);
        sessionKeys.delete(sessionID);
        if (previousKey !== undefined) retire(previousKey);
        return result;
      });
      evictIfDeleted(sessionID);
      for (const failure of failures.slice(1)) warn(`Clearing session ${sessionID} also failed`, failure);
      if (failures.length > 0) throw failures[0];
    },
    /** See {@link Runtime.dispose}. */
    dispose() {
      disposed = true;
      disposing ??= shutdown().catch((error: unknown) => warn('Disposing the memory runtime failed', error));
      // The next runtime of this build opens the database only after this one closed it.
      const entry = shared[key];
      if (entry?.runtime === runtime) entry.closing = disposing;
      return disposing;
    },
    /** See {@link ProcessRuntime.connect}. */
    connect(ctx) {
      locations.push(ctx);
      const detach = events.attach(ctx);
      let modules: readonly string[] | undefined;
      return {
        /** See {@link Connection.registered}. */
        registered(list) {
          modules = list;
          registered.set(ctx.location.directory, list);
        },
        /** See {@link Connection.disconnect}. */
        async disconnect() {
          detach();
          const index = locations.indexOf(ctx);
          if (index === -1) return;
          locations.splice(index, 1);
          if (modules !== undefined && registered.get(ctx.location.directory) === modules) {
            registered.delete(ctx.location.directory);
          }
          for (const state of sessions.values()) if (state.ctx === ctx) delete state.ctx;
          if (locations.length === 0) await runtime.dispose();
        },
      };
    },
  };
  return runtime;
}
