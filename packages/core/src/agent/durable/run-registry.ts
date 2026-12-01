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
import { MASTRA_DURABLE_EXECUTIONS_KEY } from '../request-context-snapshot';
import type { SaveQueueManager } from '../save-queue';
import { stopDurableExecutionParticipants } from './evented-execution';
import { getExecutionClaim } from './execution-fence';
import { stepFailure } from './segment-spans';
import type { RunRegistryEntry } from './types';

/**
 * Global registry for accessing run entries from workflow steps.
 * This is necessary because workflow steps don't have direct access to
 * the DurableAgent instance's registry.
 *
 * Entries are keyed by runId (which are unique UUIDs).
 *
 * Uses TTLCache to prevent unbounded memory growth: entries auto-expire
 * (refreshed on access) and the registry is hard-capped at 1000 concurrent
 * entries.
 *
 * The TTL is a crash/leak safety net, NOT an activity timeout. A run that is
 * actively executing — waiting on a tool, a sub-agent, or a model call — can
 * go arbitrarily long without anything reading its entry, and disposal is
 * destructive (it force-closes the run's stream and drops the live model and
 * tools). Such runs hold their entry alive explicitly via `markRunActive`.
 */
export const RUN_REGISTRY_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * How often active runs re-read their registry entry to refresh the sliding
 * TTL. Two orders of magnitude below the TTL, so a single missed tick is
 * harmless.
 */
export const RUN_REGISTRY_HEARTBEAT_MS = 60 * 1000;

export const globalRunRegistry = new TTLCache<string, RunRegistryEntry>({
  max: 1000,
  ttl: RUN_REGISTRY_TTL_MS,
  updateAgeOnGet: true,
  dispose: entry => {
    entry?.cleanup?.();
  },
  noDisposeOnSet: true,
});

/**
 * Entries a Mastra instance keeps for runs whose `globalRunRegistry` slot
 * belongs to another instance in this process — a sibling worker executing
 * steps of a run that instance started. The sibling rebuilds its own runtime
 * state here, exactly as a worker in another process would, without reading
 * or replacing the owner's live entry.
 */
const siblingRunEntries = new TTLCache<string, RunRegistryEntry>({
  max: 1000,
  ttl: RUN_REGISTRY_TTL_MS,
  updateAgeOnGet: true,
  dispose: entry => {
    entry?.cleanup?.();
  },
  noDisposeOnSet: true,
});

const instanceKeys = new WeakMap<object, string>();
let nextInstanceKey = 0;

function siblingKey(mastra: Mastra, runId: string): string {
  const instance = unwrapMastraTracingProxy(mastra);
  let key = instanceKeys.get(instance);
  if (!key) instanceKeys.set(instance, (key = String(++nextInstanceKey)));
  return `${key}:${runId}`;
}

function sameInstance(a: Mastra, b: Mastra): boolean {
  return unwrapMastraTracingProxy(a) === unwrapMastraTracingProxy(b);
}

function peekGlobalEntry(runId: string): RunRegistryEntry | undefined {
  return globalRunRegistry.has(runId) ? globalRunRegistry.get(runId) : undefined;
}

function peekSiblingEntry(runId: string, mastra: Mastra): RunRegistryEntry | undefined {
  const key = siblingKey(mastra, runId);
  return siblingRunEntries.has(key) ? siblingRunEntries.get(key) : undefined;
}

/**
 * Read a run's registry entry as seen from a workflow step running under `mastra`.
 *
 * The shared slot is keyed only by runId, so when another Mastra instance in
 * this process reuses the runId, a still-running workflow from the earlier run
 * would otherwise read (and write its transcript into) the new run's entry.
 * An entry owned by a different Mastra instance is treated as absent; this
 * instance sees only its own sibling entry for the run, if it has one. An
 * ownerless entry (a placeholder or rehydrated entry) is claimed by the first
 * scoped reader, so a later instance reusing the runId cannot adopt it.
 */
export function getRunRegistryEntry(runId: string, mastra: Mastra | undefined): RunRegistryEntry | undefined {
  const entry = peekGlobalEntry(runId);
  if (!mastra) return entry;
  if (entry?.mastra && sameInstance(entry.mastra, mastra)) return entry;
  const sibling = peekSiblingEntry(runId, mastra);
  if (sibling) return sibling;
  if (entry && !entry.mastra) {
    entry.mastra = mastra;
    return entry;
  }
  return undefined;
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

/**
 * Publish an entry for `runId`, owned by `mastra`. When the shared slot holds
 * another Mastra instance's live run, the entry is kept as `mastra`'s sibling
 * entry instead, so neither instance sees the other's state.
 */
export function setRunRegistryEntry(runId: string, entry: RunRegistryEntry, mastra: Mastra | undefined): void {
  if (!mastra) {
    globalRunRegistry.set(runId, entry);
    return;
  }
  entry.mastra ??= mastra;
  const current = peekGlobalEntry(runId);
  if (current?.mastra && !sameInstance(current.mastra, mastra)) {
    siblingRunEntries.set(siblingKey(mastra, runId), entry);
    return;
  }
  globalRunRegistry.set(runId, entry);
}

/** Remove the entry `mastra` sees for `runId`, leaving other instances' entries alone. */
export function deleteRunRegistryEntry(runId: string, mastra: Mastra | undefined): void {
  const entry = getRunRegistryEntry(runId, mastra);
  if (!entry) return;
  if (peekGlobalEntry(runId) === entry) globalRunRegistry.delete(runId);
  else if (mastra) siblingRunEntries.delete(siblingKey(mastra, runId));
}

type WorkflowEventRun = { runId?: unknown; parentWorkflow?: WorkflowEventRun; requestContext?: unknown };

/**
 * The Mastra instance in this process executing the durable-agent run a
 * workflow event belongs to: the one whose live entry holds the run under the
 * execution claim the event carries. Events of an earlier execution of the
 * same runId, and events of runs no instance here is executing, have none.
 */
export function getLiveExecutionOwner(data: WorkflowEventRun | undefined): Mastra | undefined {
  const requestContext = data?.requestContext;
  const executions =
    requestContext && typeof requestContext === 'object'
      ? (requestContext as Record<string, unknown>)[MASTRA_DURABLE_EXECUTIONS_KEY]
      : undefined;
  if (!executions || typeof executions !== 'object') return undefined;
  let run: WorkflowEventRun | undefined = data;
  for (let depth = 0; run && depth <= 16; depth++, run = run.parentWorkflow) {
    if (typeof run.runId !== 'string') return undefined;
    const executionId = (executions as Record<string, { executionId?: unknown } | undefined>)[run.runId]?.executionId;
    if (typeof executionId !== 'string') continue;
    const entry = peekGlobalEntry(run.runId);
    return entry?.mastra && entry.executionFence?.executionId === executionId
      ? unwrapMastraTracingProxy(entry.mastra)
      : undefined;
  }
  return undefined;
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
  // The read is the point: `updateAgeOnGet` refreshes the sliding TTL.
  for (const runId of activeRuns.keys()) {
    globalRunRegistry.get(runId);
  }
  for (const key of Array.from(siblingRunEntries.keys())) {
    if (activeRuns.has(key.slice(key.indexOf(':') + 1))) siblingRunEntries.get(key);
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

// `values()` can yield undefined: with `updateAgeOnGet`, `get()` on a missing
// runId schedules an expiration for a key that has no value.
function registryEntries(): RunRegistryEntry[] {
  return [...globalRunRegistry.values(), ...siblingRunEntries.values()].filter(entry => entry !== undefined);
}

export function getActiveDurableAgentWorkflowExecutions(mastra: Mastra): Promise<unknown>[] {
  return registryEntries().flatMap(entry =>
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
  const entry = globalRunRegistry.has(runId) ? globalRunRegistry.get(runId) : undefined;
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
    registryEntries().map(async entry => {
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
 * so the duplicate error paths (workflow failure + emitError) are safe. Never throws.
 */
export function endRunSpansWithError(
  runId: string,
  error: Error,
  options: { endSpan?: boolean; endStep?: boolean } = {},
): void {
  try {
    const entry = globalRunRegistry.has(runId) ? globalRunRegistry.get(runId) : undefined;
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
