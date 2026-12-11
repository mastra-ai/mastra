import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemory, ObservationalMemoryConfig } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { Options, Thresholds } from '../config.js';
import type { EventOf, SubscribedType } from '../host/events.js';
import type { HookMessage } from '../host/session-hooks.js';
import type { RpcActivity, RpcStatus } from '../rpc.js';

// Types shared by the server modules. Frozen after phase 1: a package that needs a change here
// reports it instead of editing this file during a parallel phase.

export type { HookMessage } from '../host/session-hooks.js';
export type { Options, Thresholds } from '../config.js';
export type { EventOf, SubscribedType } from '../host/events.js';

// ---------------------------------------------------------------------------------------------
// Engine types. `@mastra/memory/processors` exports the engine but not every type it uses, so
// the missing ones are derived from what it does export.

/** The per-call handle `om.beginTurn` returns. */
export type ObservationTurn = ReturnType<ObservationalMemory['beginTurn']>;

/** What `observation.model` and `reflection.model` accept, including dynamic model functions. */
export type ObservationalMemoryModel = NonNullable<NonNullable<ObservationalMemoryConfig['observation']>['model']>;

/** One part of a stored Mastra message. */
export type MastraPart = MastraDBMessage['content']['parts'][number];

export type { MastraDBMessage } from '@mastra/core/agent';
export type { ObservationalMemory } from '@mastra/memory/processors';

/** The two roles that call a model on the plugin's behalf; also the ids of their hidden agents. */
export type Role = 'observer' | 'reflector';

// ---------------------------------------------------------------------------------------------
// Module registration

/** What `setup` awaits when a location unloads. */
export type Cleanup = () => void | Promise<void>;

/**
 * Every server module exports one `register`. `src/index.ts` calls them in a fixed order for each
 * location and collects the cleanups.
 */
export type Register = (ctx: Plugin.Context, runtime: Runtime) => Promise<void | Cleanup>;

/** Why the server part runs inert, and the sentence the user sees. */
export interface InertReason {
  /** `invalid-options` when the options failed validation, `error` for any internal failure. */
  reason: Extract<Status['reason'], 'invalid-options' | 'error'>;
  /** Readable message: the option problems, or what failed. */
  message: string;
}

/**
 * Registered instead of every module when the plugin cannot run (invalid options, a database that
 * does not open), so the TUI still gets answers. The inert `status.get` answers with
 * `managed: false`, `reason` set to `inert.reason` and `inert.message` in `lastError.message`,
 * which is where the TUI reads it. The returned cleanup is awaited when the location unloads.
 */
export type RegisterInert = (ctx: Plugin.Context, inert: InertReason) => Promise<void | Cleanup>;

// ---------------------------------------------------------------------------------------------
// Runtime

/** Runs callbacks one at a time, in call order. */
export interface Mutex {
  /** Runs `task` after every task queued before it has settled; a failed task does not block the next. */
  run<T>(task: () => Promise<T>): Promise<T>;
}

/** Plugin-owned state of one OpenCode session, in this process only. */
export interface SessionState {
  mutex: Mutex;
  /** Context of the location that last served the session; see {@link Runtime.ctxFor}. */
  ctx?: Plugin.Context;
  lastUserId?: string;
  step: number;
  floorRetained?: ObservationTurn['floorRetained'];
  drainedPartKeys: ObservationTurn['drainedPartKeys'];
  /**
   * Replaced after each abort, so a later call starts with a live signal. A clear and an
   * interrupt both replace it, so read `abort.signal` inside the session mutex, at the start of
   * the work it should stop, never before taking the mutex.
   */
  abort: AbortController;
  /**
   * Whether the plugin manages the session's context, decided by the turn driver and persisted
   * in `ctx.storage` under `session/<id>`.
   */
  managed: { value: boolean; reason?: Status['reason'] };
  /**
   * The session's effective thresholds after settings and the context-window guard. Selects the
   * engine; unset means the options' values.
   */
  thresholds?: Thresholds;
}

/** Handler for one subscribed event type. Errors are caught and logged by the subscriber. */
export type EventHandler<Type extends SubscribedType> = (event: EventOf<Type>) => Promise<void> | void;

/** The process-wide event subscriber. */
export interface RuntimeEvents {
  /**
   * Adds the handler for `type` under a stable `key`, such as the registering module's name, and
   * returns its removal. Each location registers its modules again, so several handlers can share
   * a key; only the newest one of each key runs, so an event is handled once however many
   * locations are open. The removal drops only its own entry, which lets an older location's
   * handler take over when the newer location unloads.
   *
   * Events of one session are handled in arrival order, except `session.execution.interrupted`,
   * which is dispatched at once. Within one event, the handlers of different keys run
   * concurrently. A handler has 30 s before its session's queue moves on without it. It must not
   * take the session mutex unless it can wait for a whole turn, a blocking Observer call
   * included, because every later event of the session waits for it.
   */
  on<Type extends SubscribedType>(type: Type, key: string, handler: EventHandler<Type>): () => void;
}

export interface Runtime {
  /** Options of the first location; a location with other options warns once. */
  readonly options: Options;
  readonly mirror: Mirror;
  readonly status: StatusStore;
  readonly events: RuntimeEvents;
  /**
   * Module names registered per location directory. Diagnostics for the contract tests, which
   * read it to see every location share this runtime.
   */
  readonly registered: ReadonlyMap<string, readonly string[]>;
  /**
   * Process-wide value under `key`, created by `init` on first use. OpenCode evaluates the plugin
   * module once per location, so module-level state is not shared between locations; state that
   * one location's hook writes and another's reads (such as pending model-request nonces) lives
   * here.
   */
  shared<T>(key: string, init: () => T): T;
  /** The engine for the session's effective thresholds. Throws once the runtime is disposed. */
  engine(sessionID: string): ObservationalMemory;
  /**
   * The session's state, created on first use. The same object is returned until the session is
   * deleted, a clear included. For a session OpenCode deleted, it returns fresh state that is not
   * kept.
   */
  session(sessionID: string): SessionState;
  /** Context of the location that last served the session, else any live location's. */
  ctxFor(sessionID: string): Plugin.Context | undefined;
  /**
   * Observes a session's backlog in batches, reporting progress. Rejects with "unavailable" while
   * backlog attach is not implemented. An implementation calls `onProgress(0, total)` once before
   * its first batch: the RPC handler resolves the `attach` call at the first progress callback and
   * would otherwise wait for the whole first batch.
   */
  attach(sessionID: string, onProgress: (done: number, total: number) => void): Promise<void>;
  /**
   * Clears the session's memory: the OM record, the mirrored units and the stored flags under
   * `session/<id>`. Runs inside the session mutex. The session state is reset in place: the object,
   * its mutex and `ctx` stay; the abort controller is aborted and replaced, and the managed
   * decision, the thresholds, the step, the last user id and the carried engine state
   * (`floorRetained`, `drainedPartKeys`) go back to a fresh session's. It leaves the helper
   * sessions and their `helper/<id>/...` keys, which carry model requests and are reused; the
   * model path removes them when the session is deleted.
   */
  clearSession(sessionID: string): Promise<void>;
  /** Waits for background engine work, stops the subscriber and closes the database. */
  dispose(): Promise<void>;
}

/**
 * Builders for the parts of the runtime other modules implement. Each receives the runtime,
 * because the model shim, the mirror and attach all read session state and contexts it holds.
 */
export interface RuntimeFactories {
  /** The dynamic model function for a role; it reads the session from the engine's request context. */
  roleModel(role: Role, runtime: Runtime): ObservationalMemoryModel;
  /** The status store. */
  statusStore(): StatusStore;
  /** The mirror over the engine's storage. */
  mirror(runtime: Runtime): Mirror;
  /** Backlog attach; see {@link Runtime.attach}. */
  attach(runtime: Runtime, sessionID: string, onProgress: (done: number, total: number) => void): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Units and mirror

/** One stored OpenCode row as OM sees it. */
export interface UnitDraft {
  /** OpenCode message id; also the OM message id. */
  hostId: string;
  role: 'user' | 'assistant';
  /** A tool call and its result are folded into one `tool-invocation` with state `result`. */
  parts: MastraPart[];
  /** Positions in `event.messages` that form this unit. */
  hookIndexes: number[];
  origin: 'user' | 'assistant' | 'synthetic' | 'checkpoint';
  /** Stored host metadata; an OM checkpoint carries `{ 'mastra-om': { cursor: number } }`. */
  metadata?: Record<string, unknown>;
  /**
   * The model that produced an assistant unit. Hook messages do not carry it, so the turn driver
   * sets it. The mirror stores it as `content.metadata.provider` and `content.metadata.modelId`,
   * which the engine reads for provider-change and idle activation (`getLastModelFromMessages` in
   * packages/memory/src/processors/observational-memory/observational-memory.ts).
   */
  model?: { provider: string; modelId: string };
}

export type ToUnits = (messages: HookMessage[]) => { units: UnitDraft[]; passthrough: number[] };

export type ApplyResult = (
  messages: HookMessage[],
  input: { units: UnitDraft[]; survivingIds: Set<string>; continuation?: HookMessage },
) => HookMessage[];

/** The per-session cache of stored units over Mastra storage. Insert only. */
export interface Mirror {
  /**
   * Inserts the drafts not stored yet. `stored` holds the stored copy of each draft passed in, in
   * draft order; `added` holds the ones this call inserted. `clock` supplies a creation time for
   * rows first seen outside the hot path.
   *
   * `stored` is read from storage on every call and the caller may mutate it: the engine mutates
   * list messages in place, and background buffering writes markers onto stored rows directly, so
   * a cached copy would be stale or shared.
   */
  sync(
    sessionID: string,
    drafts: UnitDraft[],
    clock?: (hostId: string) => Date | undefined,
  ): Promise<{ stored: MastraDBMessage[]; added: MastraDBMessage[] }>;
  /** Deletes the unit `hostId` and every later unit of the session; returns the deleted ids. */
  removeFrom(sessionID: string, hostId: string): Promise<string[]>;
  /** Deletes every unit of the session and forgets its cache. */
  clear(sessionID: string): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Status

// Derived from the RPC schemas in src/rpc.ts, so the server and the TUI agree on one shape.

/** Memory state of one session. Thresholds are the effective ones, after the guard. */
export type Status = RpcStatus;

/** One entry of a session's memory history. */
export type Activity = RpcActivity;

export interface StatusChange {
  status?: Status;
  activity?: Activity & { sessionID: string };
}

export interface StatusStore {
  /** Passed to the engine as `turn.writer`; receives every `data-om-*` part. */
  writer(sessionID: string): { custom(part: unknown): Promise<void> };
  /** Merges `patch` into the session's status and notifies the subscribers. */
  set(sessionID: string, patch: Partial<Status>): void;
  /** The session's current status, or the initial one when nothing was reported. */
  get(sessionID: string): Status;
  /** Records an activity entry and notifies the subscribers. */
  activity(sessionID: string, entry: Activity): void;
  /** The session's latest activity entries, oldest first, for `status.get`. */
  recent(sessionID: string): Activity[];
  /**
   * Drops the session's status back to its initial value, empties its activity history and
   * notifies the subscribers, so a cleared memory leaves no stale entries in the UI.
   */
  reset(sessionID: string): void;
  /** Calls `listener` on every status or activity change; returns the unsubscribe function. */
  subscribe(listener: (change: StatusChange) => void): () => void;
}
