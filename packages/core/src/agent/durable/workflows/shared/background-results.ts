import { TTLCache } from '@isaacs/ttlcache';
import type { Mastra } from '../../../../mastra';
import { createRunScope, createRunScopeKey } from '../../../../mastra/run-scope';
import { unwrapMastraTracingProxy } from '../../../../observability/context';
import type { MessageList } from '../../../message-list';
import type { RunRegistryEntry } from '../../types';

/**
 * A background tool result this process applied, kept so later steps can write it into their transcript.
 *
 * `onResult` writes a finished task into the message list the tool-call step held. Later steps rebuild
 * the transcript from workflow state, which still holds the placeholder, so without this the next model
 * call would see the placeholder and the final save would write it over the stored result.
 */
export type BackgroundResultRecord = {
  toolCallId: string;
  /** Resolves once `onResult` has finished, whether or not it applied the result. */
  settled: Promise<unknown>;
  done?: boolean;
  /** Writes the result into a transcript without saving it. Set by `onResult`. */
  apply?: (messageList: MessageList) => Promise<void>;
};

const BACKGROUND_RESULTS = createRunScopeKey<Map<string, BackgroundResultRecord>>('durable-background-results');

/** How long a finished run is remembered: the registry's TTL, two hours. */
const ENDED_RUN_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Runs each Mastra instance finished, kept apart from its registry entries: an entry can also
 * disappear because the registry evicted it (its cap or TTL), which says nothing about the run. Kept
 * per instance, like the entries, so a run id another instance in this process finished (or reused)
 * does not read as ended here. Created on first use, so loading this module reads nothing else.
 */
const endedRunsByInstance = new WeakMap<object, TTLCache<string, true>>();
let endedRunsWithoutInstance: TTLCache<string, true> | undefined;

/** The record of finished runs for `mastra`, created when first written. */
function endedRunsOf(mastra: Mastra | undefined, create: boolean): TTLCache<string, true> | undefined {
  const newRecord = () => new TTLCache<string, true>({ max: 1000, ttl: ENDED_RUN_TTL_MS });
  if (!mastra) {
    if (create) endedRunsWithoutInstance ??= newRecord();
    return endedRunsWithoutInstance;
  }
  const key = unwrapMastraTracingProxy(mastra) as object;
  let record = endedRunsByInstance.get(key);
  if (!record && create) endedRunsByInstance.set(key, (record = newRecord()));
  return record;
}

/** Records that this instance is ending the run: it publishes FINISH next, after which no reader listens. */
export function markRunEnded(runId: string, mastra: Mastra | undefined): void {
  endedRunsOf(mastra, true)!.set(runId, true);
}

/** Forgets that a run with this id ended here, for a new run started under the same id. */
export function clearRunEnded(runId: string, mastra: Mastra | undefined): void {
  endedRunsOf(mastra, false)?.delete(runId);
}

/**
 * Whether this instance has positive evidence that the run ended: it finished the run. A missing
 * registry entry is not evidence, and another instance or process ending the run is not seen here.
 */
export function hasRunEnded(runId: string, mastra: Mastra | undefined): boolean {
  return endedRunsOf(mastra, false)?.has(runId) === true;
}

/**
 * How long the run waits for a background completion's chunks before it moves past them (the next
 * step after a background check, or FINISH).
 */
export const BACKGROUND_COMPLETION_PUBLISH_TIMEOUT_MS = 30_000;

let completionPublishTimeoutMs = BACKGROUND_COMPLETION_PUBLISH_TIMEOUT_MS;

/**
 * Tests only: shortens the wait for background completion publishes. Without an argument it restores
 * {@link BACKGROUND_COMPLETION_PUBLISH_TIMEOUT_MS}.
 * @internal
 */
export function __setCompletionPublishTimeoutForTests(timeoutMs?: number): void {
  completionPublishTimeoutMs = timeoutMs ?? BACKGROUND_COMPLETION_PUBLISH_TIMEOUT_MS;
}

/** Whether a chunk reports a call's outcome: its result, an error, or a tripwire that withholds it. */
function isOutcomeChunk(chunk: { type: string }): boolean {
  return chunk.type === 'tool-result' || chunk.type === 'tool-error' || chunk.type === 'tripwire';
}

/**
 * Where one background completion's outcome stands on the run stream. The run can give the call up at
 * its limit (abandon) while the outcome's publish is already in flight; readers must still get exactly
 * one outcome, so giving up waits for that publish and sends its fallback only when the publish failed.
 */
export class CompletionOutcome {
  /** The run finished without the outcome: nothing more goes out for the call. */
  abandoned = false;
  /** An outcome reached the run stream; a failure after it is not reported as the outcome. */
  published = false;
  /** Settles true when the outcome publish in flight reached the stream, false when it failed. */
  #inFlight: Promise<boolean> | undefined;

  /**
   * Publishes a chunk for the call through `emit`, unless the run gave the call up. Records an
   * outcome chunk once it is out; a failed `emit` rejects as it did.
   */
  async publish(chunk: { type: string }, emit: () => Promise<void>): Promise<void> {
    if (this.abandoned) return;
    if (!isOutcomeChunk(chunk)) return emit();
    const sending = emit();
    this.#inFlight = sending.then(
      () => true,
      () => false,
    );
    await sending;
    this.published = true;
  }

  /**
   * Gives the call up before the run's stream closes. Publishes `fallback` (the fixed still-processing
   * error) only when no outcome reached the stream, waiting for one already in flight.
   */
  async abandon(fallback: () => Promise<void>): Promise<void> {
    if (this.abandoned) return;
    this.abandoned = true;
    if (this.published || (this.#inFlight && (await this.#inFlight))) return;
    await fallback();
  }
}

/** A background completion this process is publishing for the run. */
type PendingCompletion = {
  /** Settles once its chunks went out or were given up; never rejects. */
  settled: Promise<void>;
  /** Gives it up: reports the call's outcome as still processing and drops what follows. */
  abandon: () => Promise<void>;
};

const COMPLETION_PUBLISHES = createRunScopeKey<Set<PendingCompletion>>('durable-background-completion-publishes');

/**
 * Records a background completion's chunks being processed and published in this process. The task's
 * own hooks do not wait for them, since a processor may itself wait for the task's completion; the run
 * waits for them instead, through {@link awaitCompletionPublishes}.
 * @param publish - Settles once the chunks went out or were given up
 * @param abandon - Called when the run finishes without them
 */
export function trackCompletionPublish(
  entry: RunRegistryEntry,
  publish: Promise<void>,
  abandon: () => Promise<void>,
): void {
  const scope = (entry.runScope ??= createRunScope());
  let pending = scope.get(COMPLETION_PUBLISHES);
  if (!pending) scope.set(COMPLETION_PUBLISHES, (pending = new Set()));
  // A rejected publish only ends the wait for it; it must not fail the step that waits.
  const record: PendingCompletion = { settled: publish.catch(() => {}), abandon };
  pending.add(record);
  void record.settled.then(() => pending.delete(record));
}

/**
 * Waits for the background completions this process is still publishing for the run, so their chunks
 * reach readers before the run moves past them. A completion that starts publishing during the wait is
 * waited for too, under the same deadline. Publishes running in another process are not seen here.
 * @param abandonAtLimit - Before FINISH: give up what is still pending at the limit, so each such call
 * gets a terminal outcome on the stream before it closes and nothing after it
 * @returns False when the limit passed first
 */
export async function awaitCompletionPublishes(
  entry: RunRegistryEntry | undefined,
  { abandonAtLimit = false }: { abandonAtLimit?: boolean } = {},
): Promise<boolean> {
  const pending = entry?.runScope?.get(COMPLETION_PUBLISHES);
  if (!pending?.size) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, completionPublishTimeoutMs);
    // The wait alone must not keep the process alive.
    timer.unref?.();
  });
  try {
    // Each settled record leaves the set before Promise.all resolves (its removal was registered
    // first), so the set holds what is still pending, including publishes that began meanwhile.
    while (pending.size > 0 && !timedOut) {
      await Promise.race([Promise.all([...pending].map(record => record.settled)), deadline]);
    }
  } finally {
    clearTimeout(timer);
  }
  const done = pending.size === 0;
  if (!done && abandonAtLimit) {
    for (const record of [...pending]) await record.abandon().catch(() => {});
  }
  return done;
}

/** Returns the record for `taskId`, replacing one left by an earlier attempt of the tool-call step. */
export function recordBackgroundResult(
  entry: RunRegistryEntry,
  taskId: string,
  toolCallId: string,
  settled: Promise<unknown>,
): BackgroundResultRecord {
  const scope = (entry.runScope ??= createRunScope());
  let records = scope.get(BACKGROUND_RESULTS);
  if (!records) scope.set(BACKGROUND_RESULTS, (records = new Map()));
  let record = records.get(taskId);
  if (record?.settled !== settled) {
    const created: BackgroundResultRecord = { toolCallId, settled };
    void settled.then(() => (created.done = true));
    records.set(taskId, (record = created));
  }
  return record;
}

/** Whether `onResult` has applied any result that a transcript may still need. */
export function hasAppliedBackgroundResults(entry: RunRegistryEntry | undefined): boolean {
  for (const record of entry?.runScope?.get(BACKGROUND_RESULTS)?.values() ?? []) {
    if (record.apply) return true;
  }
  return false;
}

/** Whether this process's own hook has applied `taskId`'s result, for {@link foldBackgroundResults} to fold. */
export function appliesBackgroundResultLocally(entry: RunRegistryEntry | undefined, taskId: string): boolean {
  return !!entry?.runScope?.get(BACKGROUND_RESULTS)?.get(taskId)?.apply;
}

function holdsPlaceholder(messageList: MessageList, taskId: string, toolCallId: string): boolean {
  return messageList.get.all.db().some(
    message =>
      message.role === 'assistant' &&
      message.content?.parts?.some(part => {
        if (part.type !== 'tool-invocation' || part.toolInvocation?.toolCallId !== toolCallId) return false;
        const backgroundTask = (part.providerMetadata as any)?.mastra?.backgroundTask;
        return backgroundTask?.taskId === taskId && backgroundTask.status === 'running';
      }),
  );
}

/**
 * Writes every result `onResult` has applied into `messageList` where it still shows that task's
 * placeholder. Returns whether anything changed.
 */
export async function foldBackgroundResults(
  entry: RunRegistryEntry | undefined,
  messageList: MessageList,
): Promise<boolean> {
  let changed = false;
  for (const [taskId, record] of entry?.runScope?.get(BACKGROUND_RESULTS) ?? []) {
    if (!record.apply || !holdsPlaceholder(messageList, taskId, record.toolCallId)) continue;
    await record.apply(messageList);
    changed = true;
  }
  return changed;
}

/**
 * A task's status turns terminal before its `onResult` hook runs. Waits for the hooks of recorded tasks
 * that `isFinished` reports done, giving up after `timeoutMs` so a lost completion event cannot hang the step.
 */
export async function settleFinishedBackgroundResults(
  entry: RunRegistryEntry | undefined,
  isFinished: (taskId: string) => Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const finished: Promise<unknown>[] = [];
  for (const [taskId, record] of entry?.runScope?.get(BACKGROUND_RESULTS) ?? []) {
    if (!record.done && (await isFinished(taskId))) finished.push(record.settled);
  }
  if (finished.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.all(finished), new Promise(resolve => (timer = setTimeout(resolve, timeoutMs)))]);
  } finally {
    clearTimeout(timer);
  }
}
