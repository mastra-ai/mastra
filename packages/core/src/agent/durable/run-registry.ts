import { TTLCache } from '@isaacs/ttlcache';
import type { MastraScorer } from '../../evals/base';
import { reachesOtherProcesses } from '../../events/reach';
import type { MastraLanguageModel } from '../../llm/model/shared.types';
import { executionFailureTermination } from '../../loop/shared/execution-outcome';
import type { Mastra } from '../../mastra';
import { unwrapMastraTracingProxy } from '../../observability/context';
import type { RequestContext } from '../../request-context';
import type { CoreTool } from '../../tools/types';
import type { MessageList } from '../message-list';
import type { SaveQueueManager } from '../save-queue';
import { stopDurableExecutionParticipants } from './evented-execution';
import { getExecutionClaim } from './execution-fence';
import { stepFailure } from './segment-spans';
import type { RunRegistryEntry } from './types';

/**
 * How long a run's entries stay registered without being read. Every read
 * refreshes the TTL, and the registry is hard-capped at 1000 concurrent runs,
 * which bounds memory growth.
 *
 * The TTL is a crash/leak safety net, NOT an activity timeout. A run that is
 * actively executing — waiting on a tool, a sub-agent, or a model call — can
 * go arbitrarily long without anything reading its entry, and disposal is
 * destructive (it force-closes the run's stream and drops the live model and
 * tools). Such runs hold their entries alive explicitly via `markRunActive`.
 */
export const RUN_REGISTRY_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * How often active runs re-read their registry entry to refresh the sliding
 * TTL. Two orders of magnitude below the TTL, so a single missed tick is
 * harmless.
 */
export const RUN_REGISTRY_HEARTBEAT_MS = 60 * 1000;

/**
 * A run's entries, one per Mastra instance in this process, keyed by the
 * unwrapped instance. An entry written without an instance is keyed `undefined`.
 */
type RunEntries = Map<Mastra | undefined, RunRegistryEntry>;

const runs = new TTLCache<string, RunEntries>({
  max: 1000,
  ttl: RUN_REGISTRY_TTL_MS,
  updateAgeOnGet: true,
  dispose: entries => {
    for (const entry of entries.values()) entry.cleanup?.();
  },
  noDisposeOnSet: true,
});

// `get()` on a missing runId would schedule an expiration for a key that has
// no value (`updateAgeOnGet`), so always check `has()` first.
function entriesOf(runId: string, updateAgeOnGet = true): RunEntries | undefined {
  return runs.has(runId) ? runs.get(runId, { updateAgeOnGet }) : undefined;
}

function findEntry(runId: string, mastra: Mastra | undefined, updateAgeOnGet = true) {
  const entries = entriesOf(runId, updateAgeOnGet);
  if (!entries) return undefined;
  const instance = mastra && unwrapMastraTracingProxy(mastra);
  const own = instance && entries.get(instance);
  if (own) return { entries, key: instance, entry: own };
  const unowned = entries.get(undefined);
  if (unowned) return { entries, key: undefined, entry: unowned };
  if (instance || entries.size !== 1) return undefined;
  const [key, entry] = entries.entries().next().value!;
  return { entries, key, entry };
}

/**
 * Process-wide registry for accessing run entries from workflow steps.
 * This is necessary because workflow steps don't have direct access to
 * the DurableAgent instance's registry.
 *
 * Entries are keyed by runId and Mastra instance. Several instances in one
 * process can hold an entry for the same run: the instance that started it
 * keeps its live entry, and a sibling executing some of its steps keeps the
 * state it rebuilt from storage, as a worker in another process would. An
 * instance never sees another instance's entry, so a runId reused by another
 * instance cannot read or overwrite the earlier run's state either.
 *
 * Workflow steps read through `getRunRegistryEntry(runId, mastra)`. Reads
 * without an instance keep the single-instance behavior integrations and tests
 * rely on: they see the entry written without an instance, or the run's only
 * entry.
 */
export const globalRunRegistry = {
  ttl: RUN_REGISTRY_TTL_MS,

  /**
   * The entry `mastra` holds for the run. An entry written without an instance
   * is claimed by the first instance that reads it, so a later instance reusing
   * the runId cannot adopt it.
   */
  get(runId: string, mastra?: Mastra): RunRegistryEntry | undefined {
    const found = findEntry(runId, mastra);
    if (mastra && found && found.key === undefined) {
      found.entries.delete(undefined);
      found.entries.set(unwrapMastraTracingProxy(mastra), found.entry);
      found.entry.mastra = mastra;
    }
    return found?.entry;
  },

  has(runId: string, mastra?: Mastra): boolean {
    return findEntry(runId, mastra, false) !== undefined;
  },

  /**
   * Store the entry `mastra` (by default `entry.mastra`) holds for the run and
   * restart the run's TTL. It replaces an entry written without an instance,
   * which that instance has now claimed, but no other instance's entry.
   */
  set(runId: string, entry: RunRegistryEntry, mastra: Mastra | undefined = entry.mastra): void {
    const entries: RunEntries = entriesOf(runId) ?? new Map();
    if (mastra) {
      entry.mastra ??= mastra;
      entries.delete(undefined);
    }
    entries.set(mastra && unwrapMastraTracingProxy(mastra), entry);
    runs.set(runId, entries);
  },

  /** Remove the entry `get(runId, mastra)` returns and run its cleanup. */
  delete(runId: string, mastra?: Mastra): boolean {
    const found = findEntry(runId, mastra, false);
    if (!found) return false;
    found.entries.delete(found.key);
    if (found.entries.size === 0) runs.delete(runId);
    found.entry.cleanup?.();
    return true;
  },

  /** Remove every entry, running each one's cleanup. */
  clear(): void {
    runs.clear();
  },

  /** The runIds with at least one entry. */
  keys(): IterableIterator<string> {
    return runs.keys();
  },

  /** Every instance's entries. */
  *values(): IterableIterator<RunRegistryEntry> {
    for (const entries of runs.values()) yield* entries.values();
  },
};

/** Read the entry `mastra` holds for a run, as seen from a workflow step running under it. */
export function getRunRegistryEntry(runId: string, mastra: Mastra | undefined): RunRegistryEntry | undefined {
  return globalRunRegistry.get(runId, mastra);
}

/**
 * Request-context key that identifies a run segment on engines whose steps carry no Core execution
 * claim (Inngest). The engine stores the same value on the registry entry it seeds for the segment.
 */
export const DURABLE_CONTEXT_SEGMENT_KEY = '__mastra_durableContextSegment';

/** The run segment a step belongs to: its Core execution claim, or the engine's segment id. */
export function getStepSegment(runId: string, stepContext: RequestContext | undefined): string | undefined {
  const segment = getExecutionClaim(stepContext, runId)?.executionId ?? stepContext?.get(DURABLE_CONTEXT_SEGMENT_KEY);
  return typeof segment === 'string' ? segment : undefined;
}

/**
 * The registry's live request context, when it belongs to the execution running this step. Once
 * another process claims the run (for example an approval from another host), the context cached
 * here still belongs to the previous caller and must not be reused for the new execution.
 */
export function getLiveRunRequestContext(
  entry: RunRegistryEntry | undefined,
  runId: string | undefined,
  stepContext: RequestContext | undefined,
  executionId?: string,
) {
  const live = entry?.requestContext;
  if (!live || entry.requestContextRebuilt) return undefined;
  const expectedExecutionId = executionId ?? (runId ? getExecutionClaim(stepContext, runId)?.executionId : undefined);
  if (!expectedExecutionId) {
    const stepSegment = stepContext?.get(DURABLE_CONTEXT_SEGMENT_KEY);
    if (stepSegment === undefined) return live;
    return stepSegment === entry.requestContextSegment ? live : undefined;
  }
  return runId && getExecutionClaim(live, runId)?.executionId === expectedExecutionId ? live : undefined;
}

/** Publish the entry `mastra` holds for `runId`. Other instances' entries for the run are untouched. */
export function setRunRegistryEntry(runId: string, entry: RunRegistryEntry, mastra: Mastra | undefined): void {
  globalRunRegistry.set(runId, entry, mastra);
}

/** Remove the entry `mastra` holds for `runId`, leaving other instances' entries alone. */
export function deleteRunRegistryEntry(runId: string, mastra: Mastra | undefined): void {
  globalRunRegistry.delete(runId, mastra);
}

/**
 * The Mastra instances in this process whose entry for the run holds the fence
 * of `executionId`. Usually one; every match is returned so callers can pick
 * the instance on their own pubsub.
 */
export function getExecutingInstances(runId: string, executionId: string): Mastra[] {
  return [...(entriesOf(runId, false)?.values() ?? [])].flatMap(entry =>
    entry.mastra && entry.executionFence?.executionId === executionId ? [unwrapMastraTracingProxy(entry.mastra)] : [],
  );
}

/**
 * Scorer instances a run was configured with, keyed like the serialized
 * `scorers` workflow input. Workflow input only carries scorer names, so a
 * scorer passed at call time or via `defaultOptions.scorers` that is not
 * registered on Mastra can only run in-process through this store (#27579).
 *
 * Kept apart from the run registry entry: callers typically `cleanup()` as
 * soon as the output resolves, which drops that entry before the trailing
 * scorer step runs. Entries are consumed by the scorer step; the TTL only
 * bounds runs that never reach it.
 */
const runScorerInstances = new TTLCache<string, { mastra?: Mastra; scorers: Record<string, MastraScorer> }>({
  max: 1000,
  ttl: RUN_REGISTRY_TTL_MS,
});

export function setRunScorerInstances(
  runId: string,
  scorers: Record<string, MastraScorer>,
  mastra: Mastra | undefined,
): void {
  if (Object.keys(scorers).length === 0) return;
  runScorerInstances.set(runId, { mastra, scorers });
}

/** Remove and return the run's scorer instances, unless another Mastra owns them. */
export function takeRunScorerInstances(
  runId: string,
  mastra: Mastra | undefined,
): Record<string, MastraScorer> | undefined {
  const entry = runScorerInstances.get(runId);
  if (!entry) return undefined;
  if (entry.mastra && mastra && unwrapMastraTracingProxy(entry.mastra) !== unwrapMastraTracingProxy(mastra)) {
    return undefined;
  }
  runScorerInstances.delete(runId);
  return entry.scorers;
}

/** runId -> number of in-flight operations holding the entry alive. */
const activeRuns = new Map<string, number>();
let activityHeartbeat: ReturnType<typeof setInterval> | undefined;

function runActivityHeartbeat(): void {
  // The read is the point: `updateAgeOnGet` refreshes the run's sliding TTL.
  for (const runId of activeRuns.keys()) {
    entriesOf(runId);
  }
}

const inFlightResumes = new Map<string, Map<string, symbol>>();

/**
 * Marks a resume of `toolCallId` on `runId` as in flight in this process,
 * synchronously, so a concurrent resume of the same tool call can fail fast
 * instead of queueing on the execution claim (#27365).
 *
 * @returns A release function, or `undefined` when that tool call already has
 * a resume in flight. Release is idempotent and only clears its own marker.
 */
export function markResumeInFlight(runId: string, toolCallId: string): (() => void) | undefined {
  let byToolCall = inFlightResumes.get(runId);
  if (byToolCall?.has(toolCallId)) return undefined;
  if (!byToolCall) inFlightResumes.set(runId, (byToolCall = new Map()));
  const token = Symbol(toolCallId);
  byToolCall.set(toolCallId, token);
  return () => {
    const current = inFlightResumes.get(runId);
    if (current?.get(toolCallId) !== token) return;
    current.delete(toolCallId);
    if (current.size === 0) inFlightResumes.delete(runId);
  };
}

/**
 * Clears the in-flight marker for a tool call whose resumed segment is
 * suspending again, so a later resume of it is not treated as a duplicate.
 */
export function clearResumeInFlight(runId: string, toolCallId: string): void {
  const current = inFlightResumes.get(runId);
  if (!current) return;
  current.delete(toolCallId);
  if (current.size === 0) inFlightResumes.delete(runId);
}

interface PendingColdBuild {
  promise: Promise<unknown>;
  /** Callers that joined the caller that started the build. */
  joiners: number;
  /** Callers still waiting for the build, the starter included. */
  waiting: number;
}

/** Cold rebuilds in flight, per unwrapped instance, by run id and build key. */
const pendingColdBuilds = new WeakMap<Mastra, Map<string, PendingColdBuild>>();

/** Cold rebuilds not settled yet, per unwrapped instance, including ones nobody waits for any more. */
const unsettledColdBuilds = new WeakMap<Mastra, Set<{ runId: string; settled: Promise<unknown> }>>();

/**
 * Runs `start` once for concurrent callers: a caller that arrives while a build with the same run and
 * key is pending gets that build's promise instead of starting another. The slot is dropped when the
 * build settles, before any caller resumes, so a later caller reads the registry entry the build wrote,
 * and a failed build is never handed to a caller that did not wait for it.
 *
 * A caller whose `signal` aborts stops waiting and gets the abort reason; the build and the other callers
 * go on. When every caller has stopped waiting, the slot is dropped too, so a build that never settles
 * is not joined by the steps that come after it. A caller whose signal has already aborted neither starts
 * nor joins a build.
 *
 * @param key - Everything the build depends on that can differ between steps of the run
 * @param start - Must not reject: callers apply their own rules to a failure, so it resolves to one. It
 * receives `abandoned`, true once every caller stopped waiting, so it can skip writing what nobody will use
 * @param signal - The caller's own abort signal
 * @returns The build as this caller waits for it; `started`, the build itself regardless of the caller's
 * signal, only for the caller that started it; and how many callers joined it
 */
export function shareColdBuild<T>(
  runId: string,
  mastra: Mastra,
  key: string,
  start: (abandoned: () => boolean) => Promise<T>,
  signal?: AbortSignal,
): { build: Promise<T>; started?: Promise<T>; joiners: () => number } {
  if (signal?.aborted) return { build: Promise.reject(signal.reason), joiners: () => 0 };
  const instance = unwrapMastraTracingProxy(mastra);
  let builds = pendingColdBuilds.get(instance);
  if (!builds) pendingColdBuilds.set(instance, (builds = new Map()));
  const slotKey = `${runId}\u0000${key}`;
  const dropSlot = (slot: PendingColdBuild) => {
    if (builds.get(slotKey) === slot) builds.delete(slotKey);
  };
  const stopWaiting = (slot: PendingColdBuild) => {
    slot.waiting--;
    if (slot.waiting === 0) dropSlot(slot);
  };

  const pending = builds.get(slotKey);
  if (pending) {
    pending.joiners++;
    pending.waiting++;
    const build = untilAborted(pending.promise as Promise<T>, signal, () => stopWaiting(pending));
    return { build, joiners: () => pending.joiners };
  }

  const slot: PendingColdBuild = { promise: Promise.resolve(), joiners: 0, waiting: 1 };
  let unsettled = unsettledColdBuilds.get(instance);
  if (!unsettled) unsettledColdBuilds.set(instance, (unsettled = new Set()));
  const record = { runId, settled: slot.promise };
  slot.promise = start(() => slot.waiting === 0).finally(() => {
    dropSlot(slot);
    unsettled.delete(record);
  });
  record.settled = slot.promise;
  unsettled.add(record);
  builds.set(slotKey, slot);
  const started = slot.promise as Promise<T>;
  const build = untilAborted(started, signal, () => stopWaiting(slot));
  return { build, started, joiners: () => slot.joiners };
}

/** Tests only: how many callers wait for cold builds of `runId` on `mastra`, the starters included. */
export function __coldBuildWaitersForTests(runId: string, mastra: Mastra): number {
  const builds = pendingColdBuilds.get(unwrapMastraTracingProxy(mastra));
  let waiting = 0;
  for (const [slotKey, slot] of builds ?? []) {
    if (slotKey.startsWith(`${runId}\u0000`)) waiting += slot.waiting;
  }
  return waiting;
}

/** Tests only: resolves once every cold build of `runId` on `mastra` started so far has settled. */
export async function __coldBuildsSettledForTests(runId: string, mastra: Mastra): Promise<void> {
  const unsettled = unsettledColdBuilds.get(unwrapMastraTracingProxy(mastra)) ?? [];
  const ofRun = [...unsettled].filter(build => build.runId === runId);
  await Promise.allSettled(ofRun.map(build => build.settled));
}

/** `promise`, or a rejection with the signal's reason as soon as `signal` aborts, after `onAbort` ran. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, onAbort: () => void): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onAbort();
      reject(signal.reason);
    };
    // The caller's `start` may have aborted the signal before this listener existed; it would never fire.
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Hold a run's registry entry alive while an operation is in flight.
 *
 * Durable steps await work that can outlast the registry TTL (a tool or
 * sub-agent call, a stalled model call). Nothing reads the entry while that
 * await is pending, so the sliding TTL would otherwise expire it mid-run and
 * dispose the live runtime state out from under the still-running workflow.
 *
 * Refcounted, so concurrent operations on the same run each hold their own
 * claim. The returned release is idempotent — calling it twice releases one
 * claim, not two. Always release in a `finally`; if a release is ever missed
 * the entry still expires once the heartbeat stops, so this degrades safely.
 *
 * @param runId - The unique run identifier
 * @returns A function that releases this claim
 */
export function markRunActive(runId: string): () => void {
  activeRuns.set(runId, (activeRuns.get(runId) ?? 0) + 1);

  if (!activityHeartbeat) {
    activityHeartbeat = setInterval(runActivityHeartbeat, RUN_REGISTRY_HEARTBEAT_MS);
    // Never keep the process alive just to refresh a cache.
    activityHeartbeat.unref?.();
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;

    const remaining = (activeRuns.get(runId) ?? 1) - 1;
    if (remaining > 0) {
      activeRuns.set(runId, remaining);
    } else {
      activeRuns.delete(runId);
    }

    if (activeRuns.size === 0 && activityHeartbeat) {
      clearInterval(activityHeartbeat);
      activityHeartbeat = undefined;
    }
  };
}

/**
 * Drop all activity claims and stop the heartbeat. Tests only — production
 * code releases claims through the function returned by `markRunActive`.
 */
export function __resetRunRegistryActivityForTests(): void {
  activeRuns.clear();
  if (activityHeartbeat) {
    clearInterval(activityHeartbeat);
    activityHeartbeat = undefined;
  }
}

export function getActiveDurableAgentWorkflowExecutions(mastra: Mastra): Promise<unknown>[] {
  return [...globalRunRegistry.values()].flatMap(entry =>
    entry.mastra === mastra && entry.workflowExecution ? [entry.workflowExecution] : [],
  );
}

/**
 * Whether shutdown only detaches `mastra` from this durable-agent execution rather than abandoning it: an evented
 * execution behind a broker, which another process may be executing.
 */
function detachesOnShutdown(mastra: Mastra, entry: RunRegistryEntry): boolean {
  return !!entry.eventedExecution && reachesOtherProcesses(mastra.pubsub);
}

export function isDurableAgentExecutionDetached(mastra: Mastra, runId: string): boolean {
  const entry = findEntry(runId, mastra, false)?.entry;
  return !!entry && entry.mastra === mastra && detachesOnShutdown(mastra, entry);
}

/**
 * Abandon the durable-agent executions `mastra` is still running: each stops
 * without writing and releases its run, so recovery can take it right away.
 * Executions that already settled are left alone.
 */
export async function abandonDurableAgentExecutions(mastra: Mastra): Promise<void> {
  await stopDurableExecutionParticipants(mastra);
  await Promise.allSettled(
    [...globalRunRegistry.values()].map(async entry => {
      if (entry.mastra !== mastra || !entry.executionFence) return;
      // A broker does not prove that this is the only executing process.
      if (detachesOnShutdown(mastra, entry)) entry.executionFence.detach();
      else await entry.executionFence.abandon();
    }),
  );
}

/**
 * End a run's root spans (MODEL_GENERATION then AGENT_RUN) with an error so the trace
 * still exports — stores persist only span-end events. After a resume the fresh resume
 * spans are the active root, so prefer them. Ending an already-ended span is a no-op,
 * so the duplicate error paths (workflow failure + emitError) are safe. `mastra` selects
 * the spans of the instance's entry. Never throws.
 */
export function endRunSpansWithError(
  runId: string,
  error: Error,
  options: { endSpan?: boolean; endStep?: boolean; mastra?: Mastra } = {},
): void {
  try {
    const entry = findEntry(runId, options.mastra, false)?.entry;
    if (options.endStep ?? options.endSpan ?? true) {
      entry?.openStepSpan?.error(stepFailure({ error, ...executionFailureTermination(error), endSpan: true }));
    }
    (entry?.resumeModelSpan ?? entry?.modelSpan)?.error({
      error,
      ...executionFailureTermination(error),
      endSpan: options.endSpan ?? true,
    });
    (entry?.resumeAgentSpan ?? entry?.agentSpan)?.error({
      error,
      ...executionFailureTermination(error),
      endSpan: options.endSpan ?? true,
    });
  } catch {
    // Span bookkeeping must never break error reporting.
  }
}

/**
 * Registry for per-run non-serializable state.
 *
 * During durable execution, the DurableAgent needs to store non-serializable
 * objects (tools with execute functions, SaveQueueManager, etc.) that can't
 * flow through workflow state. This registry provides a way to store and
 * retrieve these objects keyed by runId.
 *
 * The registry is scoped to a single DurableAgent instance and entries are
 * cleaned up when a run completes.
 */
export class RunRegistry {
  #entries = new Map<string, RunRegistryEntry>();

  /**
   * Register non-serializable state for a run
   * @param runId - The unique run identifier
   * @param entry - The registry entry containing tools, saveQueueManager, etc.
   */
  register(runId: string, entry: RunRegistryEntry): void {
    // Clean up any existing entry first
    this.cleanup(runId);
    this.#entries.set(runId, entry);
  }

  /**
   * Get the registry entry for a run
   * @param runId - The unique run identifier
   * @returns The registry entry or undefined if not found
   */
  get(runId: string): RunRegistryEntry | undefined {
    return this.#entries.get(runId);
  }

  /**
   * Get tools for a specific run
   * @param runId - The unique run identifier
   * @returns The tools record or an empty object if not found
   */
  getTools(runId: string): Record<string, CoreTool> {
    return this.#entries.get(runId)?.tools ?? {};
  }

  /**
   * Get SaveQueueManager for a specific run
   * @param runId - The unique run identifier
   * @returns The SaveQueueManager or undefined if not found
   */
  getSaveQueueManager(runId: string): SaveQueueManager | undefined {
    return this.#entries.get(runId)?.saveQueueManager;
  }

  /**
   * Get the language model for a specific run
   * @param runId - The unique run identifier
   * @returns The MastraLanguageModel or undefined if not found
   */
  getModel(runId: string): MastraLanguageModel | undefined {
    return this.#entries.get(runId)?.model;
  }

  /**
   * Check if a run is registered
   * @param runId - The unique run identifier
   * @returns True if the run is registered
   */
  has(runId: string): boolean {
    return this.#entries.has(runId);
  }

  /**
   * Cleanup and remove a run's entry from the registry
   * @param runId - The unique run identifier
   */
  cleanup(runId: string): void {
    const entry = this.#entries.get(runId);
    if (entry) {
      // Call cleanup function if provided
      entry.cleanup?.();
      this.#entries.delete(runId);
    }
  }

  /**
   * Get the number of active runs in the registry
   */
  get size(): number {
    return this.#entries.size;
  }

  /**
   * Get all active run IDs
   */
  get runIds(): string[] {
    return Array.from(this.#entries.keys());
  }

  /**
   * Clear all entries from the registry
   * Calls cleanup on each entry before removing
   */
  clear(): void {
    for (const runId of this.#entries.keys()) {
      this.cleanup(runId);
    }
  }
}

/**
 * Extended registry entry that also stores the MessageList reference.
 * This is useful for accessing message state outside of workflow steps
 * (e.g., for callbacks that need to read messages).
 */
export interface ExtendedRunRegistryEntry extends RunRegistryEntry {
  /** MessageList reference for callback access */
  messageList?: MessageList;
  /** Thread ID for memory */
  threadId?: string;
  /** Resource ID for memory */
  resourceId?: string;
}

/**
 * Extended run registry that also stores MessageList references and memory info
 */
export class ExtendedRunRegistry extends RunRegistry {
  #messageLists = new Map<string, MessageList>();
  #memoryInfo = new Map<string, { threadId?: string; resourceId?: string }>();

  /**
   * Register non-serializable state for a run including MessageList
   */
  registerWithMessageList(
    runId: string,
    entry: RunRegistryEntry,
    messageList: MessageList,
    memoryInfo?: { threadId?: string; resourceId?: string },
  ): void {
    this.register(runId, entry);
    this.#messageLists.set(runId, messageList);
    if (memoryInfo) {
      this.#memoryInfo.set(runId, memoryInfo);
    }
  }

  /**
   * Get MessageList for a specific run
   */
  getMessageList(runId: string): MessageList | undefined {
    return this.#messageLists.get(runId);
  }

  /**
   * Get memory info for a specific run
   */
  getMemoryInfo(runId: string): { threadId?: string; resourceId?: string } | undefined {
    return this.#memoryInfo.get(runId);
  }

  /**
   * Override cleanup to also remove MessageList and memory info
   */
  override cleanup(runId: string): void {
    super.cleanup(runId);
    this.#messageLists.delete(runId);
    this.#memoryInfo.delete(runId);
  }

  /**
   * Override clear to also clear MessageLists and memory info
   */
  override clear(): void {
    super.clear();
    this.#messageLists.clear();
    this.#memoryInfo.clear();
  }
}
