import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemory, ObservationalMemoryConfig } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { Options, Thresholds } from '../config.js';
import type { EventOf, EventType } from '../host/events.js';
import type { HookMessage } from '../host/session-hooks.js';
import type { RpcActivity, RpcStatus } from '../rpc.js';

// Types shared by the server modules. Frozen after phase 1: a package that needs a change here
// reports it instead of editing this file during a parallel phase.

export type { HookMessage } from '../host/session-hooks.js';
export type { Options, Thresholds } from '../config.js';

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

/**
 * Registered instead of every module when the options are invalid, so the TUI still gets answers
 * and can say which field is wrong. `reason` is the validation message.
 */
export type RegisterInert = (ctx: Plugin.Context, reason: string) => Promise<void | Cleanup>;

// ---------------------------------------------------------------------------------------------
// Runtime

/** Runs callbacks one at a time, in call order. */
export interface Mutex {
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
  /** Replaced after each abort, so a later call starts with a live signal. */
  abort: AbortController;
  /** Decided by WP5 and persisted in `ctx.storage` under `session/<id>`. */
  managed: { value: boolean; reason?: Status['reason'] };
  /**
   * The session's effective thresholds after settings and the context-window guard. Selects the
   * engine; unset means the options' values.
   */
  thresholds?: Thresholds;
}

/** Handler for one subscribed event type. Errors are caught and logged by the subscriber. */
export type EventHandler<Type extends EventType> = (event: EventOf<Type>) => Promise<void> | void;

/** The process-wide event subscriber. */
export interface RuntimeEvents {
  /** Adds a handler; returns its removal. The subscription widens to `type` when needed. */
  on<Type extends EventType>(type: Type, handler: EventHandler<Type>): () => void;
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
  /** The engine for the session's effective thresholds. */
  engine(sessionID: string): ObservationalMemory;
  session(sessionID: string): SessionState;
  /** Context of the location that last served the session, else any live location's. */
  ctxFor(sessionID: string): Plugin.Context | undefined;
  /** Observes a session's backlog in batches. Rejects with "unavailable" until WP8. */
  attach(sessionID: string, onProgress: (done: number, total: number) => void): Promise<void>;
  /** Removes the session's observations, mirrored units, helper session keys and stored flags. */
  clearSession(sessionID: string): Promise<void>;
  /** Waits for background engine work, stops the subscriber and closes the database. */
  dispose(): Promise<void>;
}

/**
 * Builders for the parts other packages own. Each receives the runtime, because the model shim,
 * the mirror and attach all read session state and contexts the runtime holds.
 */
export interface RuntimeFactories {
  /** WP4: the dynamic model function for a role, reading the session from the request context. */
  roleModel(role: Role, runtime: Runtime): ObservationalMemoryModel;
  /** WP6: the status store. */
  statusStore(): StatusStore;
  /** WP3: the mirror over the engine's storage. */
  mirror(runtime: Runtime): Mirror;
  /** WP8: backlog attach. */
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
}

export type ToUnits = (messages: HookMessage[]) => { units: UnitDraft[]; passthrough: number[] };

export type ApplyResult = (
  messages: HookMessage[],
  input: { units: UnitDraft[]; survivingIds: Set<string>; continuation?: HookMessage },
) => HookMessage[];

/** The per-session cache of stored units over Mastra storage. Insert only. */
export interface Mirror {
  sync(
    sessionID: string,
    drafts: UnitDraft[],
    clock?: (hostId: string) => Date | undefined,
  ): Promise<{ stored: MastraDBMessage[]; added: MastraDBMessage[] }>;
  removeFrom(sessionID: string, hostId: string): Promise<string[]>;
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
  set(sessionID: string, patch: Partial<Status>): void;
  get(sessionID: string): Status;
  activity(sessionID: string, entry: Activity): void;
  /** The session's latest activity entries, oldest first, for `status.get`. */
  recent(sessionID: string): Activity[];
  subscribe(listener: (change: StatusChange) => void): () => void;
}
