import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { RpcStatus } from '../rpc.js';
import { fillRoleModels } from './agents.js';
import { resourceIdOf } from './mirror.js';
import type { ObservationTurn, Runtime, SessionState } from './runtime.js';
import { pinTimeZone } from './temporal.js';
import { parentOf } from './turn-engine.js';
import type { CachedReminders } from './turn-engine.js';
import type { UnitDraft } from './units.js';

export type LiveSource = 'input' | 'response';

export interface ActorModel {
  provider: string;
  modelId: string;
}

// A retry must start from the state before its first attempt: `prepare()` records drained parts
// and replaces the floor, so the carried state would count unanswered output as read.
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
  readonly state: SessionState;
  decided: boolean;
  /** The `managed` object the check stored; a clear or an attach replaces it, which makes the memo stale. */
  decision?: SessionState['managed'];
  pausedUntil?: number;
  timeZone: string;
  snapshot?: RetrySnapshot;
  previousModel?: ActorModel;
  /** Sent as live by a finished step after step 0; drained parts miss buffer-sealed and paused steps. */
  readIds?: Set<string>;
  lastLive?: Map<string, LiveSource>;
  lastViewIds?: Set<string>;
  interrupted?: boolean;
  revertedAt?: number;
  tooSmall?: boolean;
  gaps?: { fingerprint: string; cached: CachedReminders };
}

/** Stored under `session/<sessionID>` in `ctx.storage`. */
interface SessionFlags {
  managed: boolean;
  reason?: RpcStatus['reason'];
  timeZone?: string;
  revertedAt?: number;
}

function flagsKey(sessionID: string): string {
  return `session/${sessionID}`;
}

type FlagStorage = Pick<Plugin.Context['storage'], 'get' | 'set' | 'remove'>;

export async function readFlags(storage: FlagStorage, sessionID: string): Promise<SessionFlags | undefined> {
  const value = await storage.get(flagsKey(sessionID));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.managed !== 'boolean') return undefined;
  return {
    managed: record.managed,
    ...(typeof record.reason === 'string' ? { reason: record.reason as RpcStatus['reason'] } : {}),
    ...(typeof record.timeZone === 'string' ? { timeZone: record.timeZone } : {}),
    ...(typeof record.revertedAt === 'number' ? { revertedAt: record.revertedAt } : {}),
  };
}

export async function writeFlags(storage: FlagStorage, sessionID: string, flags: SessionFlags): Promise<void> {
  await storage.set(flagsKey(sessionID), { ...flags });
}

/** Sessions whose flags say memory manages them; child and helper sessions never do. */
export async function managedSessions(storage: Pick<Plugin.Context['storage'], 'scan'>): Promise<string[]> {
  const prefix = flagsKey('');
  const ids: string[] = [];
  let after: string | undefined;
  do {
    const page = await storage.scan({ prefix, ...(after === undefined ? {} : { after }) });
    for (const { key, value } of page.entries) {
      if ((value as { managed?: unknown } | null)?.managed === true) ids.push(key.slice(prefix.length));
    }
    after = page.next;
  } while (after !== undefined);
  return ids;
}

// On the runtime, because each location evaluates this module anew.
function memos(runtime: Runtime): Map<string, TurnMemo> {
  return runtime.shared('mastra-om.turn.memos', () => new Map<string, TurnMemo>());
}

/** The session's memo, recreated when its state was evicted or its `managed` decision replaced. */
export function turnMemo(runtime: Runtime, sessionID: string, state: SessionState): TurnMemo {
  const all = memos(runtime);
  let memo = all.get(sessionID);
  if (memo === undefined || memo.state !== state || (memo.decided && memo.decision !== state.managed)) {
    memo = { state, decided: false, timeZone: 'UTC' };
    all.set(sessionID, memo);
  }
  return memo;
}

/** The driver's decision when it made one in this process, else the stored flags. */
export async function isManaged(runtime: Runtime, ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  if (!runtime.options.enabled) return false;
  const state = runtime.session(sessionID);
  const memo = turnMemo(runtime, sessionID, state);
  if (memo.decided) return state.managed.value;
  return (await readFlags(ctx.storage, sessionID))?.managed === true;
}

export function existingMemo(runtime: Runtime, sessionID: string): TurnMemo | undefined {
  return memos(runtime).get(sessionID);
}

export function forgetMemo(runtime: Runtime, sessionID: string): void {
  memos(runtime).delete(sessionID);
}

/**
 * Records a revert into observed history, so the continuation warns about undone work. A session
 * without stored flags has no observations yet and gets nothing stored.
 */
export async function noteRevert(runtime: Runtime, sessionID: string, storage: FlagStorage, at: number): Promise<void> {
  const memo = existingMemo(runtime, sessionID);
  if (memo !== undefined) memo.revertedAt = at;
  const flags = await readFlags(storage, sessionID);
  if (flags !== undefined) await writeFlags(storage, sessionID, { ...flags, revertedAt: at });
}

export async function clearRevert(memo: TurnMemo, sessionID: string, storage: FlagStorage): Promise<void> {
  delete memo.revertedAt;
  const flags = await readFlags(storage, sessionID);
  if (flags?.revertedAt === undefined) return;
  const { revertedAt: _dropped, ...rest } = flags;
  await writeFlags(storage, sessionID, rest);
}

/**
 * Decides once whether the plugin manages the session: a stored decision wins; otherwise a child
 * session or a backlog session (no record, more history than the blocking threshold, left to
 * `/memory attach`) is unmanaged. Pins the reminder time zone.
 */
export async function decideManaged(input: {
  ctx: Plugin.Context;
  runtime: Runtime;
  sessionID: string;
  memo: TurnMemo;
  om: ObservationalMemory;
  units: UnitDraft[];
}): Promise<void> {
  const { ctx, runtime, sessionID, memo, om, units } = input;
  const flags = await readFlags(ctx.storage, sessionID);
  let managed: SessionState['managed'];
  if (flags !== undefined) {
    managed = flags.reason === undefined ? { value: flags.managed } : { value: flags.managed, reason: flags.reason };
  } else if ((await parentOf(ctx, sessionID)) !== undefined) {
    managed = { value: false, reason: 'child' };
  } else if (await isBacklog(om, sessionID, units)) {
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
  // A backlog session shows the models attach would use.
  if (managed.value || managed.reason === 'backlog' || managed.reason === 'detached') {
    void fillRoleModels(ctx, runtime, sessionID);
  }
}

function reasonOf(managed: SessionState['managed']): { reason?: RpcStatus['reason'] } {
  return managed.reason === undefined ? {} : { reason: managed.reason };
}

// A session with an OM record was managed before, so it is never a backlog.
async function isBacklog(om: ObservationalMemory, sessionID: string, units: UnitDraft[]): Promise<boolean> {
  if ((await om.getRecord(sessionID, resourceIdOf(sessionID))) !== null) return false;
  const now = new Date();
  const messages = units.map((unit): MastraDBMessage => ({
    id: unit.hostId,
    role: unit.role,
    createdAt: now,
    threadId: sessionID,
    content: { format: 2, parts: unit.parts },
  }));
  const tokens = await om.getTokenCounter().countMessagesAsync(messages);
  return tokens >= (om.getObservationConfig().blockAfter ?? Infinity);
}
