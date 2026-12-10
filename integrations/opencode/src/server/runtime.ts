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

/** The runtime with the parts only `src/index.ts` uses. */
export interface ProcessRuntime extends Runtime {
  /** Resolves once the database is open and its tables exist; rejects when it cannot open. */
  ready(): Promise<void>;
  /**
   * Adds a location: its context serves events and sessions, and `modules` is recorded in
   * `registered`. The returned function removes it again; removing the last location disposes
   * the runtime, so a host shutdown closes the database.
   */
  connect(ctx: Plugin.Context, modules: readonly string[]): () => Promise<void>;
  /** Whether {@link Runtime.dispose} ran. */
  readonly disposed: boolean;
}

interface Shared {
  runtime: ProcessRuntime;
  options: Options;
  build: string;
  /** Builds a newer one took the runtime from. */
  retired: Set<string>;
}

// OpenCode evaluates the plugin module once per location and module state is not shared between
// them, so the runtime hangs off a process-wide symbol.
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
  if (existing?.build === build && !existing.runtime.disposed) {
    if (!isDeepStrictEqual(existing.options, options)) {
      warnOnce('Another location passed different options. The first options stay in effect until OpenCode restarts.');
    }
    return existing.runtime;
  }
  const retired = new Set(existing?.retired);
  const runtime = createRuntime(options, factories);
  if (retired.has(build)) {
    warnOnce('A newer build of the plugin runs in this process. Locations on this build get no memory until they reload.');
    void runtime.dispose();
    return runtime;
  }
  if (existing !== undefined && existing.build !== build) {
    retired.add(existing.build);
    void existing.runtime.dispose().catch((error: unknown) => warn('Disposing the previous build failed', error));
  }
  shared[key] = { runtime, options, build, retired };
  return runtime;
}

/** A mutex over a promise chain; a failed task does not block the next one. */
function createMutex(): Mutex {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run(task) {
      const result = tail.then(task, task);
      tail = result.catch(() => {});
      return result;
    },
  };
}

/** Cache key of the engine for a set of thresholds. */
function engineKey(thresholds: Thresholds): string {
  return `${thresholds.messageTokens}:${thresholds.observationTokens}`;
}

/** Waits for `promise`, giving up after `ms` so a stuck engine cannot hold up a shutdown. */
async function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  try {
    await Promise.race([promise.then(() => {}), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Builds the database, engine cache, session table and subscriber for `options`. */
function createRuntime(options: Options, factories: RuntimeFactories): ProcessRuntime {
  const events = createEventHub();
  const locations: Plugin.Context[] = [];
  const registered = new Map<string, readonly string[]>();
  const sessions = new Map<string, SessionState>();
  const engines = new Map<string, ObservationalMemory>();
  /** The engine key each session last used, to retire engines no session needs. */
  const sessionKeys = new Map<string, string>();
  const retiring = new Set<Promise<void>>();
  const defaultKey = engineKey(optionThresholds(options));
  let disposed = false;
  let mirror: Mirror | undefined;
  const values = new Map<string, unknown>();

  // One client per process: sessions move between locations, so the database is global like
  // `ctx.storage`. The store is built eagerly but opened in `ready`, which setup awaits.
  let store: LibSQLStore | undefined;
  let memory: MemoryStorage | undefined;
  let opening: Promise<void> | undefined;

  /** Opens the database once; a failure is kept so every location reports the same error. */
  const open = async () => {
    const file = databasePath();
    mkdirSync(path.dirname(file), { recursive: true });
    store = new LibSQLStore({ id: 'mastra-om', url: databaseUrl(file) });
    await store.init();
    const domain = await store.getStore('memory');
    if (domain === undefined) throw new Error('The database has no memory store');
    memory = domain;
  };

  /** Retires the engine under `key` once no session uses it, after its background work ends. */
  const retire = (engineKeyToRetire: string) => {
    if (engineKeyToRetire === defaultKey) return;
    if ([...sessionKeys.values()].includes(engineKeyToRetire)) return;
    const engine = engines.get(engineKeyToRetire);
    if (engine === undefined) return;
    engines.delete(engineKeyToRetire);
    const settling = engine
      .settled()
      .catch((error: unknown) => warn('A retired engine failed while settling', error))
      .finally(() => retiring.delete(settling));
    retiring.add(settling);
  };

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

  const runtime: ProcessRuntime = {
    options,
    events,
    registered,
    status: factories.statusStore(),
    // Lazy because the mirror factory receives the runtime it belongs to.
    get mirror() {
      mirror ??= factories.mirror(runtime);
      return mirror;
    },
    get disposed() {
      return disposed;
    },
    ready() {
      opening ??= open();
      return opening;
    },
    shared<T>(name: string, init: () => T): T {
      if (!values.has(name)) values.set(name, init());
      return values.get(name) as T;
    },
    engine(sessionID) {
      const thresholds = runtime.session(sessionID).thresholds ?? optionThresholds(options);
      const next = engineKey(thresholds);
      let engine = engines.get(next);
      if (engine === undefined) {
        engine = createEngine(thresholds);
        engines.set(next, engine);
      }
      const previous = sessionKeys.get(sessionID);
      sessionKeys.set(sessionID, next);
      if (previous !== undefined && previous !== next) retire(previous);
      return engine;
    },
    session(sessionID) {
      let state = sessions.get(sessionID);
      if (state === undefined) {
        state = {
          mutex: createMutex(),
          step: 0,
          drainedPartKeys: new Map(),
          abort: new AbortController(),
          managed: { value: false },
        };
        sessions.set(sessionID, state);
      }
      return state;
    },
    ctxFor(sessionID) {
      const ctx = sessions.get(sessionID)?.ctx;
      // A context whose location unloaded can no longer call the host.
      return ctx !== undefined && locations.includes(ctx) ? ctx : locations[0];
    },
    attach(sessionID, onProgress) {
      return factories.attach(runtime, sessionID, onProgress);
    },
    async clearSession(sessionID) {
      // Every step runs even when one fails, so a broken mirror does not leave stored flags.
      const failures: unknown[] = [];
      const attempt = async (step: () => Promise<unknown>) => {
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      };
      sessions.get(sessionID)?.abort.abort();
      if (memory !== undefined) await attempt(() => runtime.engine(sessionID).clear(sessionID));
      await attempt(() => runtime.mirror.clear(sessionID));
      const ctx = runtime.ctxFor(sessionID);
      if (ctx !== undefined) {
        await attempt(() => ctx.storage.remove(`session/${sessionID}`));
        await attempt(async () => {
          let after: string | undefined;
          do {
            const page = await ctx.storage.scan({ prefix: `helper/${sessionID}/`, ...(after ? { after } : {}) });
            for (const entry of page.entries) await ctx.storage.remove(entry.key);
            after = page.next;
          } while (after !== undefined);
        });
      }
      sessions.delete(sessionID);
      const previous = sessionKeys.get(sessionID);
      sessionKeys.delete(sessionID);
      if (previous !== undefined) retire(previous);
      if (failures.length > 0) throw failures[0];
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      events.close();
      for (const state of sessions.values()) state.abort.abort();
      const settling = [...engines.values()].map((engine) => engine.settled());
      await withTimeout(Promise.allSettled([...settling, ...retiring]), SETTLE_TIMEOUT_MS);
      engines.clear();
      if (shared[key]?.runtime === runtime) delete shared[key];
      try {
        await opening;
        await store?.close();
      } catch (error) {
        warn('Closing the memory database failed', error);
      }
    },
    connect(ctx, modules) {
      locations.push(ctx);
      registered.set(ctx.location.directory, modules);
      const detach = events.attach(ctx);
      return async () => {
        detach();
        const index = locations.indexOf(ctx);
        if (index !== -1) locations.splice(index, 1);
        if (registered.get(ctx.location.directory) === modules) registered.delete(ctx.location.directory);
        for (const state of sessions.values()) if (state.ctx === ctx) delete state.ctx;
        if (locations.length === 0) await runtime.dispose();
      };
    },
  };
  return runtime;
}
