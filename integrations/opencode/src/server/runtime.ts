import { mkdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MastraCompositeStore, MemoryStorage } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import { optionThresholds, parseOptions, PRESET } from '../config.js';
import type { Options, Thresholds } from '../config.js';
import type { DetachResult, RpcStatus } from '../rpc.js';
import type { Role } from './agents.js';
import { detachSessions } from './detach.js';
import { createEventHub } from './events.js';
import type { RuntimeEvents } from './events.js';
import { warn, warnOnce } from './log.js';
import type { Mirror } from './mirror.js';
import type { ObservationalMemoryModel } from './model.js';
import { effectiveThresholds } from './settings.js';
import type { StatusStore } from './status.js';
import { readFlags, writeFlags } from './turn-state.js';

// `@mastra/memory/processors` does not export the turn type, so it is derived.
export type ObservationTurn = ReturnType<ObservationalMemory['beginTurn']>;

export type Cleanup = () => void | Promise<void>;

interface Mutex {
  /** A failed task does not block the next. */
  run<T>(task: () => Promise<T>): Promise<T>;
}

/** Plugin-owned state of one OpenCode session, in this process only. */
export interface SessionState {
  mutex: Mutex;
  ctx?: Plugin.Context;
  lastUserId?: string;
  step: number;
  floorRetained?: ObservationTurn['floorRetained'];
  drainedPartKeys: ObservationTurn['drainedPartKeys'];
  /** Replaced by a clear or an interrupt: read `abort.signal` inside the session mutex. */
  abort: AbortController;
  /** Decided by the turn driver, persisted in `ctx.storage` under `session/<id>`. */
  managed: { value: boolean; reason?: RpcStatus['reason'] };
  /** After settings and the context-window guard; selects the engine. Unset means the options'. */
  thresholds?: Thresholds;
  /** The session's project's `recall` option, recorded with `thresholds`; also selects the engine. */
  recall?: boolean;
  /** System prompt and tools of the last `context` call, which detach counts into its estimate. */
  lastRequest?: { system: unknown; tools: unknown };
}

export interface Runtime {
  /** Options of the location whose modules received this runtime; the mirror and model shim never read them. */
  readonly options: Options;
  readonly mirror: Mirror;
  readonly status: StatusStore;
  readonly events: RuntimeEvents;
  /** Module names per location directory, for diagnostics. */
  readonly registered: ReadonlyMap<string, readonly string[]>;
  /** Process-wide value per key: module state is per location, this is shared by all of them. */
  shared<T>(key: string, init: () => T): T;
  /** Throws once the runtime is disposed. */
  engine(sessionID: string): ObservationalMemory;
  /** Same object until the session is deleted, a clear included; a deleted session gets unkept state. */
  session(sessionID: string): SessionState;
  /** Context of the location that last served the session, else any live location's. */
  ctxFor(sessionID: string): Plugin.Context | undefined;
  /** Implementations call `onProgress(0, total)` before the first batch: the RPC call resolves there. */
  attach(sessionID: string, onProgress: (done: number, total: number) => void): Promise<void>;
  /** Hands the session, or every managed session, back to OpenCode (src/server/detach.ts). */
  detach(ctx: Plugin.Context, input: { scope: 'session' | 'all'; sessionID?: string }): Promise<DetachResult>;
  /**
   * Clears the OM record, mirrored units and `session/<id>` flags inside the session mutex, and
   * resets the state in place (object, mutex and `ctx` stay). Helper sessions and their keys stay.
   */
  clearSession(sessionID: string, options?: { keepDetached?: boolean }): Promise<void>;
  dispose(): Promise<void>;
}

export interface RuntimeFactories {
  /** Reads the session from the engine's request context. */
  roleModel(role: Role, runtime: Runtime): ObservationalMemoryModel;
  statusStore(): StatusStore;
  mirror(runtime: Runtime): Mirror;
  attach(runtime: Runtime, sessionID: string, onProgress: (done: number, total: number) => void): Promise<void>;
}

const SETTLE_TIMEOUT_MS = 10_000;
const CLEAR_SETTLE_TIMEOUT_MS = 5_000;

export interface Connection {
  registered(modules: readonly string[]): void;
  /** Removing the last location disposes the runtime, so a host shutdown closes the database. */
  disconnect(): Promise<void>;
}

/** The runtime with the parts only `src/index.ts` uses. */
export interface ProcessRuntime extends Runtime {
  /** Rejects when the database cannot open or the runtime is disposed. */
  ready(): Promise<void>;
  /** Call before setup awaits anything, so a location leaving meanwhile cannot dispose the runtime. */
  connect(ctx: Plugin.Context): Connection;
  readonly disposed: boolean;
}

interface Shared {
  /** Unset after the runtime disposed itself; the next location creates a new one. */
  runtime?: ProcessRuntime;
  build: string;
  /** Builds a newer one replaced; kept across disposal so they never take the runtime back. */
  retired: Set<string>;
  /** The last runtime's dispose; a new runtime opens the database only after it. */
  closing: Promise<void>;
}

// OpenCode evaluates a local plugin module once per location (packages/plugin/src/source.node.ts),
// so the runtime hangs off a process-wide symbol.
const key = Symbol.for('mastra-om');
const shared = globalThis as typeof globalThis & { [key]?: Shared };
const build = buildId(import.meta.url);

// File and mtime, without the per-location `__opencode_reload` query (packages/plugin/src/source.node.ts).
function buildId(url: string): string {
  const file = new URL(url);
  file.search = '';
  file.hash = '';
  try {
    return `${file.href}@${statSync(fileURLToPath(file)).mtimeMs}`;
  } catch {
    return file.href;
  }
}

/**
 * The process-wide runtime as one location sees it: storage, engines, session state and events
 * are shared, `options` are the location's. A runtime from another build is never handed out; a
 * retired build gets a disposed runtime of its own, since the host may set an old module up again
 * when the new one fails to load.
 */
export function getRuntime(options: Options, factories: RuntimeFactories): ProcessRuntime {
  const existing = shared[key];
  if (existing?.build === build && existing.runtime && !existing.runtime.disposed) {
    return forLocation(existing.runtime, options, factories);
  }
  const retired = new Set(existing?.retired);
  if (retired.has(build)) {
    warnOnce(
      'A newer build of the plugin runs in this process. Locations on this build get no memory until they reload.',
    );
    const runtime = createRuntime(factories, Promise.resolve());
    void runtime.dispose();
    return forLocation(runtime, options, factories);
  }
  let closing = existing?.closing ?? Promise.resolve();
  if (existing !== undefined && existing.build !== build) {
    retired.add(existing.build);
    if (existing.runtime) closing = existing.runtime.dispose();
  }
  const runtime = createRuntime(factories, closing);
  shared[key] = { runtime, build, retired, closing };
  return forLocation(runtime, options, factories);
}

// Every hook, tool and handler of a location gets this view, so it reads that location's options.
function forLocation(runtime: ProcessRuntime, options: Options, factories: RuntimeFactories): ProcessRuntime {
  const view: ProcessRuntime = Object.create(runtime, {
    options: { value: options },
    attach: {
      value: (sessionID: string, onProgress: (done: number, total: number) => void) =>
        factories.attach(view, sessionID, onProgress),
    },
    detach: {
      value: (ctx: Plugin.Context, input: Parameters<Runtime['detach']>[1]) => detachSessions(view, ctx, input),
    },
  });
  return view;
}

interface TrackedMutex extends Mutex {
  readonly pending: number;
}

function createMutex(): TrackedMutex {
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  return {
    get pending() {
      return pending;
    },
    run(task) {
      pending++;
      const result = tail.then(task, task);
      tail = result.catch(() => {});
      const done = () => {
        pending--;
      };
      // Registered before the caller can await `result`, so the caller sees its task counted out.
      void result.then(done, done);
      return result;
    },
  };
}

type LocalState = SessionState & { mutex: TrackedMutex };

const DEFAULT_OPTIONS = parseOptions(undefined);

// Bounds the deleted-session set; a call arriving more than this many deletions later keeps state again.
const DELETED_MEMORY = 1024;

// On the runtime, not in module state: every location evaluates its own copy of this module.
function storeHolder(runtime: Runtime): { store?: MastraCompositeStore } {
  return runtime.shared<{ store?: MastraCompositeStore }>('mastra-om.store', () => ({}));
}

/** The open database as a composite store, for the recall tool's `Memory`; undefined when closed. */
export function compositeStore(runtime: Runtime): MastraCompositeStore | undefined {
  return storeHolder(runtime).store;
}

// Under OpenCode's own data root, on every platform (packages/util/src/global-roots.ts).
function databasePath(env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(data, 'opencode', 'plugins', 'mastra-om', 'memory.db');
}

// Not `pathToFileURL`: libsql cannot open its `/C:/...` form on Windows.
function databaseUrl(file: string): string {
  return `file:${file.replaceAll('\\', '/').replace(/[%?#]/g, char => encodeURIComponent(char))}`;
}

function engineKey(thresholds: Thresholds, recall: boolean): string {
  return `${thresholds.messageTokens}:${thresholds.observationTokens}:${recall}`;
}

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

function createRuntime(factories: RuntimeFactories, previous: Promise<void>): ProcessRuntime {
  const events = createEventHub();
  const locations: Plugin.Context[] = [];
  const registered = new Map<string, readonly string[]>();
  const sessions = new Map<string, LocalState>();
  const deleted = new Set<string>();
  const engines = new Map<string, ObservationalMemory>();
  /** The engine key each session last used, to retire engines no session needs. */
  const sessionKeys = new Map<string, string>();
  const retiring = new Map<ObservationalMemory, Promise<void>>();
  const values = new Map<string, unknown>();
  // Ratios become tokens per session; a session not yet computed uses those of an unknown window.
  const defaultThresholds = effectiveThresholds(optionThresholds(DEFAULT_OPTIONS), undefined)!;
  const defaultKey = engineKey(defaultThresholds, DEFAULT_OPTIONS.recall);
  let disposed = false;
  let disposing: Promise<void> | undefined;
  let mirror: Mirror | undefined;

  // One client per process: sessions move between locations, like `ctx.storage`.
  let store: LibSQLStore | undefined;
  let memory: MemoryStorage | undefined;
  let opening: Promise<void> | undefined;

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
    storeHolder(runtime).store = store;
  };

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

  const resetState = (state: LocalState) => {
    state.abort.abort();
    state.abort = new AbortController();
    state.step = 0;
    delete state.lastUserId;
    delete state.floorRetained;
    state.drainedPartKeys.clear();
    state.managed = { value: false };
    delete state.thresholds;
    delete state.recall;
  };

  // Only once nothing is queued on the mutex: a queued task must keep its object, or it would run
  // beside a fresh state. OpenCode calls no hook for a deleted session, so nothing new arrives.
  const evictIfDeleted = (sessionID: string) => {
    const state = sessions.get(sessionID);
    if (!deleted.has(sessionID) || state === undefined || state.mutex.pending > 0) return;
    sessions.delete(sessionID);
    const previousKey = sessionKeys.get(sessionID);
    sessionKeys.delete(sessionID);
    if (previousKey !== undefined) retire(previousKey);
  };

  events.on('session.deleted', 'runtime', async event => {
    const { sessionID } = event.data;
    deleted.add(sessionID);
    for (const old of deleted) {
      if (deleted.size <= DELETED_MEMORY) break;
      deleted.delete(old);
    }
    const state = sessions.get(sessionID);
    if (state !== undefined) await state.mutex.run(async () => {});
    evictIfDeleted(sessionID);
  });

  const createEngine = (thresholds: Thresholds, recall: boolean) => {
    if (memory === undefined) throw new Error('The memory database is not open yet');
    return new ObservationalMemory({
      ...PRESET,
      retrieval: recall ? PRESET.retrieval : false,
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

  // Every step runs even when one fails, so a broken mirror does not leave stored flags.
  const clear = async (sessionID: string, state: SessionState | undefined, keepDetached: boolean) => {
    const failures: unknown[] = [];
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
      // A chunk still being written would recreate the record; after a threshold change that work
      // may belong to a retiring engine, so those are waited for too.
      const settling = [engine, ...retiring.keys()].map(candidate =>
        candidate.settled({ threadId: sessionID }).catch(() => {}),
      );
      await withTimeout(Promise.all(settling), CLEAR_SETTLE_TIMEOUT_MS);
      await attempt(() => engine.clear(sessionID));
    }
    await attempt(() => runtime.mirror.clear(sessionID));
    const ctx = runtime.ctxFor(sessionID);
    // Helper session keys stay for reuse; the model path removes them when the session is deleted.
    if (ctx !== undefined) {
      await attempt(async () => {
        // Without flags the driver would take a detached session on again.
        if (keepDetached && (await readFlags(ctx.storage, sessionID))?.reason === 'detached') {
          await writeFlags(ctx.storage, sessionID, { managed: false, reason: 'detached' });
        } else await ctx.storage.remove(`session/${sessionID}`);
      });
    }
    return failures;
  };

  const shutdown = async () => {
    events.close();
    for (const state of sessions.values()) state.abort.abort();
    const settling = [...engines.values()].map(engine => engine.settled());
    await withTimeout(Promise.allSettled([...settling, ...retiring.values()]), SETTLE_TIMEOUT_MS);
    engines.clear();
    delete storeHolder(runtime).store;
    const entry = shared[key];
    // The entry stays, with its retired set, so a retired build cannot take over.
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
    // Process-wide parts (mirror, model shim) never read options; each location's view sets its own.
    options: DEFAULT_OPTIONS,
    events,
    registered,
    status: factories.statusStore(),
    // Lazy because the mirror factory receives the runtime.
    get mirror() {
      mirror ??= factories.mirror(runtime);
      return mirror;
    },
    get disposed() {
      return disposed;
    },
    ready() {
      if (disposed) return Promise.reject(new Error('The memory runtime is disposed'));
      opening ??= open();
      return opening;
    },
    shared<T>(name: string, init: () => T): T {
      if (!values.has(name)) values.set(name, init());
      return values.get(name) as T;
    },
    engine(sessionID) {
      if (disposed) throw new Error('The memory runtime is disposed');
      const state = runtime.session(sessionID);
      const recall = state.recall ?? DEFAULT_OPTIONS.recall;
      const thresholds = state.thresholds ?? defaultThresholds;
      const next = engineKey(thresholds, recall);
      let engine = engines.get(next);
      if (engine === undefined) {
        engine = createEngine(thresholds, recall);
        engines.set(next, engine);
      }
      const previousKey = sessionKeys.get(sessionID);
      sessionKeys.set(sessionID, next);
      if (previousKey !== undefined && previousKey !== next) retire(previousKey);
      return engine;
    },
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
      if (!deleted.has(sessionID)) sessions.set(sessionID, state);
      return state;
    },
    ctxFor(sessionID) {
      const ctx = sessions.get(sessionID)?.ctx;
      // An unloaded location's plugin scope is closed (packages/plugin/src/promise/adapter.ts `fromPromise`).
      return ctx !== undefined && locations.includes(ctx) ? ctx : locations[0];
    },
    attach(sessionID, onProgress) {
      return factories.attach(runtime, sessionID, onProgress);
    },
    detach(ctx, input) {
      return detachSessions(runtime, ctx, input);
    },
    async clearSession(sessionID, { keepDetached = false } = {}) {
      const state = runtime.session(sessionID) as LocalState;
      // Reset in place, never replaced: a task queued on this mutex shares the object with every
      // later caller, so two turns never run side by side.
      const failures = await state.mutex.run(async () => {
        const result = await clear(sessionID, state, keepDetached);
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
    dispose() {
      disposed = true;
      disposing ??= shutdown().catch((error: unknown) => warn('Disposing the memory runtime failed', error));
      const entry = shared[key];
      if (entry?.runtime === runtime) entry.closing = disposing;
      return disposing;
    },
    connect(ctx) {
      locations.push(ctx);
      const detach = events.attach(ctx);
      let modules: readonly string[] | undefined;
      return {
        registered(list) {
          modules = list;
          registered.set(ctx.location.directory, list);
        },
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
