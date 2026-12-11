import type { Plugin } from '@opencode/plugin';
import { PRESET } from '../config.js';
import { parentOf } from '../host/context-request.js';
import type {
  MastraDBMessage,
  ObservationalMemory,
  ObservationTurn,
  Runtime,
  SessionState,
  Status,
  Thresholds,
  UnitDraft,
} from './contracts.js';
import { resourceIdOf } from './mirror.js';
import { pinTimeZone } from './temporal.js';
import type { CachedReminders } from './turn-engine.js';

/** Which bucket a live unit enters the engine's list in. */
export type LiveSource = 'input' | 'response';

/** The model that served a call, as the engine names it. */
export interface ActorModel {
  provider: string;
  modelId: string;
}

/**
 * The engine handoff state as it was before the first attempt of a call. An identical message
 * list is a retry, and it must start from this state: `prepare()` records drained parts once its
 * save succeeds and replaces the retention floor, so a retry that read the carried state would
 * treat output the model never answered as already read.
 */
interface RetrySnapshot {
  fingerprint: string;
  step: number;
  liveIds: Map<string, LiveSource>;
  drainedPartKeys: ObservationTurn['drainedPartKeys'];
  floorRetained: ObservationTurn['floorRetained'];
  readIds: Set<string>;
}

/** Turn driver state of one session that the shared contract does not hold. */
export interface TurnMemo {
  /** The session state this memo belongs to. */
  readonly state: SessionState;
  /** Whether the managed check ran; afterwards `state.managed` is the answer. */
  decided: boolean;
  /**
   * The `managed` object the check stored. A clear resets the state in place with a new one, and
   * backlog attach replaces it too, so a different object means this memo is stale.
   */
  decision?: SessionState['managed'];
  /** Until when blocking model calls are skipped after a final model failure, in epoch ms. */
  pausedUntil?: number;
  /** Zone the temporal reminders are written in, fixed for the session. */
  timeZone: string;
  snapshot?: RetrySnapshot;
  /** The model of the previous call, which produced the assistant rows first seen in this call. */
  previousModel?: ActorModel;
  /**
   * Units of the current turn that were sent as live in a finished step after step 0, so the
   * model has read them. The engine's drained parts miss some: a buffer step moves sealed output
   * to memory before its drain, and a paused step runs no drain at all.
   */
  readIds?: Set<string>;
  /** The live units of the previous call, which a retry after a partial reply keeps live. */
  lastLive?: Map<string, LiveSource>;
  /** Unit ids of the previous call's view, to tell which units are new to this one. */
  lastViewIds?: Set<string>;
  /** Whether an execution of the session was interrupted since the previous call. */
  interrupted?: boolean;
  /** When the session was reverted into observed history, in epoch ms; see {@link noteRevert}. */
  revertedAt?: number;
  /** Whether the last call found the model's window too small for memory. */
  tooSmall?: boolean;
  /** The temporal reminders of the last fingerprint; they depend only on the units in view. */
  gaps?: { fingerprint: string; cached: CachedReminders };
}

/** Flags kept per session in `ctx.storage` under `session/<sessionID>`. */
export interface SessionFlags {
  managed: boolean;
  reason?: Status['reason'];
  /** Zone the session's temporal reminders are written in. */
  timeZone?: string;
  /** When the session was reverted into observed history, in epoch ms. */
  revertedAt?: number;
}

/** The `ctx.storage` key of a session's flags. */
function flagsKey(sessionID: string): string {
  return `session/${sessionID}`;
}

/** The plugin storage the flags live in. */
type FlagStorage = Pick<Plugin.Context['storage'], 'get' | 'set' | 'remove'>;

/** Reads a session's stored flags; undefined when none are stored or the value is not flags. */
export async function readFlags(storage: FlagStorage, sessionID: string): Promise<SessionFlags | undefined> {
  const value = await storage.get(flagsKey(sessionID));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.managed !== 'boolean') return undefined;
  return {
    managed: record.managed,
    ...(typeof record.reason === 'string' ? { reason: record.reason as Status['reason'] } : {}),
    ...(typeof record.timeZone === 'string' ? { timeZone: record.timeZone } : {}),
    ...(typeof record.revertedAt === 'number' ? { revertedAt: record.revertedAt } : {}),
  };
}

/** Stores a session's flags. */
export async function writeFlags(storage: FlagStorage, sessionID: string, flags: SessionFlags): Promise<void> {
  await storage.set(flagsKey(sessionID), { ...flags });
}

/** Memos by session id, shared by every location because each one evaluates this module anew. */
function memos(runtime: Runtime): Map<string, TurnMemo> {
  return runtime.shared('mastra-om.turn.memos', () => new Map<string, TurnMemo>());
}

/**
 * The session's memo, created when missing or stale: the session state was replaced (a deleted
 * session's state is evicted) or its `managed` decision was replaced by a clear or an attach.
 */
export function turnMemo(runtime: Runtime, sessionID: string, state: SessionState): TurnMemo {
  const all = memos(runtime);
  let memo = all.get(sessionID);
  if (memo === undefined || memo.state !== state || (memo.decided && memo.decision !== state.managed)) {
    memo = { state, decided: false, timeZone: 'UTC' };
    all.set(sessionID, memo);
  }
  return memo;
}

/** The session's memo if the driver has seen the session, without creating one. */
export function existingMemo(runtime: Runtime, sessionID: string): TurnMemo | undefined {
  return memos(runtime).get(sessionID);
}

/** Drops the session's memo, for a deleted session. */
export function forgetMemo(runtime: Runtime, sessionID: string): void {
  memos(runtime).delete(sessionID);
}

/**
 * Records that the session was reverted into observed history at `at` (epoch ms), so the
 * continuation message warns that observations written after that point may describe undone
 * work. Kept in the memo when the driver has one and in the stored flags when they exist; a
 * session without flags has not been decided yet and has no observations to warn about.
 */
export async function noteRevert(runtime: Runtime, sessionID: string, storage: FlagStorage, at: number): Promise<void> {
  const memo = existingMemo(runtime, sessionID);
  if (memo !== undefined) memo.revertedAt = at;
  const flags = await readFlags(storage, sessionID);
  if (flags !== undefined) await writeFlags(storage, sessionID, { ...flags, revertedAt: at });
}

/** Drops the revert note from the memo and the stored flags, once observations no longer predate it. */
export async function clearRevert(memo: TurnMemo, sessionID: string, storage: FlagStorage): Promise<void> {
  delete memo.revertedAt;
  const flags = await readFlags(storage, sessionID);
  if (flags?.revertedAt === undefined) return;
  const { revertedAt: _dropped, ...rest } = flags;
  await writeFlags(storage, sessionID, rest);
}

/**
 * Decides once whether the plugin manages the session and records the answer in
 * `memo.state.managed`, the status store and the session's stored flags. A stored decision wins;
 * otherwise a session with a parent is a child, and a session that has no record yet but already
 * holds more unobserved history than the blocking threshold is a backlog, which `/memory attach`
 * observes in batches instead of one very large Observer call.
 *
 * Also pins the session's reminder time zone: the stored one, else this process's zone.
 */
export async function decideManaged(input: {
  ctx: Plugin.Context;
  runtime: Runtime;
  sessionID: string;
  memo: TurnMemo;
  om: ObservationalMemory;
  units: UnitDraft[];
  thresholds: Thresholds;
}): Promise<void> {
  const { ctx, runtime, sessionID, memo, om, units, thresholds } = input;
  const flags = await readFlags(ctx.storage, sessionID);
  let managed: SessionState['managed'];
  if (flags !== undefined) {
    managed = flags.reason === undefined ? { value: flags.managed } : { value: flags.managed, reason: flags.reason };
  } else if ((await parentOf(ctx, sessionID)) !== undefined) {
    managed = { value: false, reason: 'child' };
  } else if (await isBacklog(om, sessionID, units, thresholds)) {
    managed = { value: false, reason: 'backlog' };
  } else {
    managed = { value: true };
  }
  const timeZone = flags?.timeZone ?? pinTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  if (flags === undefined || flags.timeZone === undefined) {
    await writeFlags(ctx.storage, sessionID, { ...flags, managed: managed.value, ...reasonOf(managed), timeZone });
  }
  memo.state.managed = managed;
  memo.decision = managed;
  memo.timeZone = timeZone;
  if (flags?.revertedAt !== undefined) memo.revertedAt = flags.revertedAt;
  memo.decided = true;
  runtime.status.set(sessionID, { managed: managed.value, reason: managed.reason });
}

/** `{ reason }` when the decision has one, for spreading into flags. */
function reasonOf(managed: SessionState['managed']): { reason?: Status['reason'] } {
  return managed.reason === undefined ? {} : { reason: managed.reason };
}

/**
 * Whether a session seen for the first time already holds more history than one blocking
 * observation should take. A session with an OM record was managed before, so it never counts.
 */
async function isBacklog(
  om: ObservationalMemory,
  sessionID: string,
  units: UnitDraft[],
  thresholds: Thresholds,
): Promise<boolean> {
  if ((await om.getRecord(sessionID, resourceIdOf(sessionID))) !== null) return false;
  const now = new Date();
  const messages = units.map(
    (unit): MastraDBMessage => ({
      id: unit.hostId,
      role: unit.role,
      createdAt: now,
      threadId: sessionID,
      content: { format: 2, parts: unit.parts },
    }),
  );
  const tokens = await om.getTokenCounter().countMessagesAsync(messages);
  return tokens >= PRESET.observation.blockAfter * thresholds.messageTokens;
}
