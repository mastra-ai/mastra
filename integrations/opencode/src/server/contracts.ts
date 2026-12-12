import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemory, ObservationalMemoryConfig } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { Options, Thresholds } from '../config.js';
import type { EventOf, SubscribedType } from '../host/events.js';
import type { HookMessage } from '../host/session-hooks.js';
import type { RpcActivity, RpcStatus } from '../rpc.js';

export type { HookMessage } from '../host/session-hooks.js';
export type { Options, Thresholds } from '../config.js';
export type { EventOf, SubscribedType } from '../host/events.js';

// `@mastra/memory/processors` does not export these engine types, so they are derived.
export type ObservationTurn = ReturnType<ObservationalMemory['beginTurn']>;
export type ObservationalMemoryModel = NonNullable<NonNullable<ObservationalMemoryConfig['observation']>['model']>;
export type MastraPart = MastraDBMessage['content']['parts'][number];

export type { MastraDBMessage } from '@mastra/core/agent';
export type { ObservationalMemory } from '@mastra/memory/processors';

/** Also the ids of the hidden agents. */
export type Role = 'observer' | 'reflector';

export type Cleanup = () => void | Promise<void>;

/** Each server module exports one; `src/index.ts` calls them in a fixed order per location. */
export type Register = (ctx: Plugin.Context, runtime: Runtime) => Promise<void | Cleanup>;

export interface InertReason {
  reason: Extract<Status['reason'], 'invalid-options' | 'error'>;
  message: string;
}

/**
 * Registered instead of every module when the plugin cannot run. The inert `status.get` answers
 * `managed: false`, `reason: inert.reason` and `inert.message` in `lastError.message`.
 */
export type RegisterInert = (ctx: Plugin.Context, inert: InertReason) => Promise<void | Cleanup>;

export interface Mutex {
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
  managed: { value: boolean; reason?: Status['reason'] };
  /** After settings and the context-window guard; selects the engine. Unset means the options'. */
  thresholds?: Thresholds;
  /** The session's project's `recall` option, recorded with `thresholds`; also selects the engine. */
  recall?: boolean;
}

export type EventHandler<Type extends SubscribedType> = (event: EventOf<Type>) => Promise<void> | void;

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
  /**
   * Clears the OM record, mirrored units and `session/<id>` flags inside the session mutex, and
   * resets the state in place (object, mutex and `ctx` stay). Helper sessions and their keys stay.
   */
  clearSession(sessionID: string): Promise<void>;
  dispose(): Promise<void>;
}

export interface RuntimeFactories {
  /** Reads the session from the engine's request context. */
  roleModel(role: Role, runtime: Runtime): ObservationalMemoryModel;
  statusStore(): StatusStore;
  mirror(runtime: Runtime): Mirror;
  attach(runtime: Runtime, sessionID: string, onProgress: (done: number, total: number) => void): Promise<void>;
}

/** One stored OpenCode row as OM sees it. */
export interface UnitDraft {
  /** OpenCode message id; also the OM message id. */
  hostId: string;
  role: 'user' | 'assistant';
  /** A tool call and its result fold into one `tool-invocation` with state `result`. */
  parts: MastraPart[];
  /** Positions in `event.messages` that form this unit. */
  hookIndexes: number[];
  origin: 'user' | 'assistant' | 'synthetic' | 'checkpoint';
  /** An OM checkpoint carries `{ 'mastra-om': { cursor: number } }`. */
  metadata?: Record<string, unknown>;
  /** Set by the turn driver; stored as `content.metadata.provider/modelId` for provider-change activation. */
  model?: { provider: string; modelId: string };
}

export type ToUnits = (messages: HookMessage[]) => { units: UnitDraft[]; passthrough: number[] };

export type ApplyResult = (
  messages: HookMessage[],
  input: { units: UnitDraft[]; survivingIds: Set<string>; continuation?: HookMessage },
) => HookMessage[];

/** Insert only. */
export interface Mirror {
  /**
   * `stored` holds the stored copy of each draft, in draft order, read fresh on every call so the
   * caller may mutate it. `clock` dates rows first seen outside the hot path.
   */
  sync(
    sessionID: string,
    drafts: UnitDraft[],
    clock?: (hostId: string) => Date | undefined,
  ): Promise<{ stored: MastraDBMessage[]; added: MastraDBMessage[] }>;
  /** Deletes `hostId` and every later unit; returns the deleted ids. */
  removeFrom(sessionID: string, hostId: string): Promise<string[]>;
  clear(sessionID: string): Promise<void>;
}

export type Status = RpcStatus;
export type Activity = RpcActivity;

export interface StatusChange {
  status?: Status;
  activity?: Activity & { sessionID: string };
}

export interface StatusStore {
  /** Passed to the engine as `turn.writer`. */
  writer(sessionID: string): { custom(part: unknown): Promise<void> };
  set(sessionID: string, patch: Partial<Status>): void;
  get(sessionID: string): Status;
  activity(sessionID: string, entry: Activity): void;
  /** Oldest first. */
  recent(sessionID: string): Activity[];
  /** Back to the initial status with no activity, notifying subscribers. */
  reset(sessionID: string): void;
  subscribe(listener: (change: StatusChange) => void): () => void;
}
