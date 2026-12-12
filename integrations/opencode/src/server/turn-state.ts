import { isDeepStrictEqual } from 'node:util';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { statusSchema } from '../rpc.js';
import { resourceIdOf } from './mirror.js';
import type { Project } from './project.js';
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
  gaps?: { fingerprint: string; cached: CachedReminders };
}

const configSchema = z
  .object({
    /** Absent: not decided yet. */
    managed: z.boolean(),
    reason: statusSchema.shape.reason,
    timeZone: z.string(),
    revertedAt: z.number(),
    /** Key of the project whose hook served the session last. */
    project: z.string(),
    thresholds: z.object({ messageTokens: z.number(), observationTokens: z.number() }),
    recall: z.boolean(),
    models: z.object({ observer: z.string(), reflector: z.string() }),
    /** The session's model window cannot hold memory. */
    tooSmall: z.literal(true),
  })
  .partial();

/** Stored under `session/<sessionID>` in `ctx.storage`; a value that does not parse reads as empty. */
export type SessionConfig = z.infer<typeof configSchema>;

export type ConfigPatch = { [Key in keyof SessionConfig]?: SessionConfig[Key] | undefined };

function flagsKey(sessionID: string): string {
  return `session/${sessionID}`;
}

type FlagStorage = Pick<Plugin.Context['storage'], 'get' | 'set'>;

export async function readConfig(storage: FlagStorage, sessionID: string): Promise<SessionConfig> {
  const parsed = configSchema.safeParse(await storage.get(flagsKey(sessionID)));
  return parsed.success ? parsed.data : {};
}

/** The stored config of a decided session. */
export async function readFlags(
  storage: FlagStorage,
  sessionID: string,
): Promise<(SessionConfig & { managed: boolean }) | undefined> {
  const config = await readConfig(storage, sessionID);
  return config.managed === undefined ? undefined : { ...config, managed: config.managed };
}

/**
 * The one writer of `session/<sessionID>`: merges `patch` into the stored value (undefined removes a
 * field), writes only on change and publishes it as the session's status config. From a hook it
 * also sets the thresholds and recall that pick the session's engine, changed or not.
 */
export async function recordConfig(
  runtime: Runtime,
  storage: FlagStorage,
  sessionID: string,
  patch: ConfigPatch,
  hook = false,
): Promise<SessionConfig> {
  const state = runtime.session(sessionID);
  const read = state.config ?? (await readConfig(storage, sessionID));
  // Another write may have landed during the read; merging into it keeps both.
  const stored = state.config ?? read;
  const next: SessionConfig = { ...stored, ...patch };
  for (const key of Object.keys(patch) as Array<keyof SessionConfig>) {
    if (patch[key] === undefined) delete next[key];
  }
  state.config = next;
  if (hook) {
    state.thresholds = next.thresholds;
    state.recall = next.recall;
  }
  runtime.status.config(sessionID, next);
  if (!isDeepStrictEqual(stored, next)) await storage.set(flagsKey(sessionID), next);
  return next;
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
export async function isManaged(runtime: Runtime, project: Project, sessionID: string): Promise<boolean> {
  if (!project.options.enabled) return false;
  const state = runtime.session(sessionID);
  const memo = turnMemo(runtime, sessionID, state);
  if (memo.decided) return state.managed.value;
  return (await readFlags(project.ctx.storage, sessionID))?.managed === true;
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
  // A session not decided yet has no observations to warn about.
  if ((await readFlags(storage, sessionID)) === undefined) return;
  await recordConfig(runtime, storage, sessionID, { revertedAt: at });
}

export async function clearRevert(
  runtime: Runtime,
  memo: TurnMemo,
  sessionID: string,
  storage: FlagStorage,
): Promise<void> {
  delete memo.revertedAt;
  await recordConfig(runtime, storage, sessionID, { revertedAt: undefined });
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
  await recordConfig(runtime, ctx.storage, sessionID, { managed: managed.value, reason: managed.reason, timeZone });
  memo.state.managed = managed;
  memo.decision = managed;
  memo.timeZone = timeZone;
  if (flags?.revertedAt !== undefined) memo.revertedAt = flags.revertedAt;
  memo.decided = true;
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
