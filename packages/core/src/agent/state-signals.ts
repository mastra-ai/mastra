import type { MastraMemory } from '../memory/memory';
import type { MemoryConfigInternal, StorageThreadType } from '../memory/types';
import { isQueueThreadId } from '../storage/domains/memory/queue-thread';
import type { MessageList } from './message-list';
import type { MastraDBMessage } from './message-list/state/types';
import { createSignal, mastraDBMessageToSignal } from './signals';
import type { AgentStateSignalInput, CreatedAgentSignal } from './signals';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type StateSignalTracking = {
  currentCacheKey?: string;
  currentMode?: 'snapshot' | 'delta';
  version?: number;
  lastSignalId?: string;
  lastSnapshotSignalId?: string;
  updatedAt?: string;
  activeCopies?: Array<{ id: string; cacheKey?: string; mode?: 'snapshot' | 'delta'; version?: number }>;
};

export type ActiveStateSignal = CreatedAgentSignal & {
  type: 'state';
  metadata?: Record<string, unknown> & {
    state?: {
      id?: string;
      threadId?: string;
      cacheKey?: string;
      version?: number;
      mode?: 'snapshot' | 'delta';
    };
  };
};

export type StateSignalHistory = {
  activeStateSignals: ActiveStateSignal[];
  contextWindow: {
    hasSnapshot: boolean;
  };
  lastSnapshot?: ActiveStateSignal;
  deltasSinceSnapshot: ActiveStateSignal[];
};

export type ApplyStateSignalResult =
  | { skipped: true; reason: 'unchanged'; stateId: string; tracking?: StateSignalTracking }
  | { skipped: false; signal: CreatedAgentSignal; stateId: string; version: number; tracking: StateSignalTracking };

export function getStateSignalsMetadata(threadMetadata?: Record<string, unknown>): Record<string, StateSignalTracking> {
  if (!threadMetadata) return {};
  const mastra = threadMetadata.mastra;
  if (!isPlainObject(mastra)) return {};
  const stateSignals = mastra.stateSignals;
  return isPlainObject(stateSignals) ? (stateSignals as Record<string, StateSignalTracking>) : {};
}

export function setStateSignalMetadata(
  threadMetadata: Record<string, unknown> | undefined,
  stateId: string,
  tracking: StateSignalTracking,
): Record<string, unknown> {
  const existing = threadMetadata ?? {};
  const existingMastra = isPlainObject(existing.mastra) ? existing.mastra : {};
  const existingStateSignals = isPlainObject(existingMastra.stateSignals) ? existingMastra.stateSignals : {};

  return {
    ...existing,
    mastra: {
      ...existingMastra,
      stateSignals: {
        ...existingStateSignals,
        [stateId]: tracking,
      },
    },
  };
}

function signalCreatedAt(signal: ActiveStateSignal): number {
  const createdAt = signal.createdAt instanceof Date ? signal.createdAt : new Date(signal.createdAt);
  const timestamp = createdAt.getTime();
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

export function sortStateSignals(signals: ActiveStateSignal[]): ActiveStateSignal[] {
  return signals
    .map((signal, index) => ({ signal, index }))
    .sort((left, right) => signalCreatedAt(left.signal) - signalCreatedAt(right.signal) || left.index - right.index)
    .map(({ signal }) => signal);
}

export function dbMessagesToStateSignals(
  messages: MastraDBMessage[],
  stateId: string | undefined,
  threadId: string,
): ActiveStateSignal[] {
  return sortStateSignals(
    messages
      .filter(message => message.role === 'signal' && !isQueueThreadId(message.threadId))
      .map(message => {
        try {
          return mastraDBMessageToSignal(message);
        } catch {
          return undefined;
        }
      })
      .filter(
        (signal): signal is ActiveStateSignal =>
          signal?.type === 'state' &&
          isPlainObject(signal.metadata?.state) &&
          (!stateId || signal.metadata.state.id === stateId) &&
          signal.metadata.state.threadId === threadId,
      ),
  );
}

export function getActiveStateSignals(
  messageList: MessageList,
  stateId: string | undefined,
  threadId: string,
): ActiveStateSignal[] {
  return dbMessagesToStateSignals(messageList.get.all.db(), stateId, threadId);
}

export function mergeStateSignals(...signalGroups: ActiveStateSignal[][]): ActiveStateSignal[] {
  const signalsById = new Map<string, ActiveStateSignal>();
  for (const signal of signalGroups.flat()) {
    signalsById.set(signal.id, signal);
  }
  return sortStateSignals([...signalsById.values()]);
}

export function deriveStateSignalHistory(activeStateSignals: ActiveStateSignal[]): StateSignalHistory {
  const sortedStateSignals = sortStateSignals(activeStateSignals);
  const lastSnapshotIndex = sortedStateSignals.findLastIndex(signal => signal.metadata?.state?.mode === 'snapshot');
  const lastSnapshot = lastSnapshotIndex >= 0 ? sortedStateSignals[lastSnapshotIndex] : undefined;
  const deltasSinceSnapshot = sortedStateSignals
    .slice(lastSnapshotIndex + 1)
    .filter(signal => signal.metadata?.state?.mode === 'delta');

  return {
    activeStateSignals: sortedStateSignals,
    contextWindow: {
      hasSnapshot: Boolean(lastSnapshot),
    },
    lastSnapshot,
    deltasSinceSnapshot,
  };
}

export async function resolveStateSignalHistory({
  messageList,
  memory,
  threadId,
  stateId,
  tracking,
}: {
  messageList: MessageList;
  memory: MastraMemory;
  threadId: string;
  stateId: string;
  tracking?: StateSignalTracking;
}): Promise<StateSignalHistory> {
  const localStateSignals = getActiveStateSignals(messageList, stateId, threadId);
  const localHistory = deriveStateSignalHistory(localStateSignals);
  const contextWindow = localHistory.contextWindow;

  if (localHistory.contextWindow.hasSnapshot || !tracking?.lastSnapshotSignalId) {
    return { ...localHistory, contextWindow };
  }

  const memoryStore = await memory.storage.getStore('memory');
  if (!memoryStore) return { ...localHistory, contextWindow };

  const trackedSignalIds = new Set<string>();
  for (const activeCopy of tracking.activeCopies ?? []) {
    trackedSignalIds.add(activeCopy.id);
  }
  trackedSignalIds.add(tracking.lastSnapshotSignalId);

  if (trackedSignalIds.size === 0 || typeof memoryStore.listMessagesById !== 'function') {
    return { ...localHistory, contextWindow };
  }

  const storedMessages = await memoryStore.listMessagesById({ messageIds: [...trackedSignalIds] });
  const storedStateSignals = dbMessagesToStateSignals(storedMessages.messages, stateId, threadId);
  const resolvedStateSignals = mergeStateSignals(storedStateSignals, localStateSignals);

  return {
    ...deriveStateSignalHistory(resolvedStateSignals.length > 0 ? resolvedStateSignals : localStateSignals),
    contextWindow,
  };
}

export function createStateSignalInput(
  input: AgentStateSignalInput | (Omit<AgentStateSignalInput, 'id'> & { id?: string }),
  options?: { defaultId?: string; acceptedAt?: Date },
): {
  stateId: string;
  signal: Extract<CreatedAgentSignal, { type: 'state' }>;
  mode: 'snapshot' | 'delta';
  cacheKey: string;
} {
  const stateId = input.id ?? options?.defaultId;
  if (!stateId) {
    throw new Error('state signal id is required');
  }
  if (!input.cacheKey) {
    throw new Error('state signal cacheKey is required');
  }

  const mode = input.mode ?? 'snapshot';
  const { id: _stateId, cacheKey, mode: _mode, value, delta, metadata, ...signalInput } = input;
  const signal = createSignal({
    ...signalInput,
    type: 'state',
    tagName: signalInput.tagName ?? 'state',
    acceptedAt: options?.acceptedAt,
    metadata: {
      ...metadata,
      state: {
        ...(isPlainObject(metadata?.state) ? metadata.state : {}),
        id: stateId,
        cacheKey,
        mode,
      },
      ...(value !== undefined ? { value } : {}),
      ...(delta !== undefined ? { delta } : {}),
    },
  });

  return { stateId, signal, mode, cacheKey };
}

type PublishStateSignalArgs = {
  input: AgentStateSignalInput | (Omit<AgentStateSignalInput, 'id'> & { id?: string });
  thread: StorageThreadType;
  threadId: string;
  messageList?: MessageList;
  activeStateSignals?: ActiveStateSignal[];
  defaultId?: string;
  acceptedAt?: Date;
  beforeAddSignal?: () => void;
  writeSignal?: (signal: CreatedAgentSignal) => Promise<void> | void;
};

/**
 * Adds and publishes a state signal and returns its next tracking without saving the thread.
 * The caller stores `tracking` under `metadata.mastra.stateSignals[stateId]`; {@link applyStateSignal}
 * does that right away, the processor runner batches it per step.
 */
export async function publishStateSignal({
  input,
  thread,
  threadId,
  messageList,
  activeStateSignals,
  defaultId,
  acceptedAt,
  beforeAddSignal,
  writeSignal,
}: PublishStateSignalArgs): Promise<ApplyStateSignalResult> {
  const { stateId, signal, cacheKey, mode } = createStateSignalInput(input, { defaultId, acceptedAt });
  const activeSignals =
    activeStateSignals ?? (messageList ? getActiveStateSignals(messageList, stateId, threadId) : []);
  const tracking = getStateSignalsMetadata(thread.metadata)[stateId];

  const usesActiveWindow = Boolean(messageList || activeStateSignals);
  const hasActiveCopy = activeSignals.some(
    signal => signal.metadata?.state?.cacheKey === cacheKey && signal.metadata?.state?.mode === mode,
  );
  const matchesCurrentState =
    tracking?.currentCacheKey === cacheKey &&
    (tracking.currentMode === mode || (!tracking.currentMode && hasActiveCopy));
  if (matchesCurrentState && (!usesActiveWindow || hasActiveCopy)) {
    return { skipped: true, reason: 'unchanged', stateId, tracking };
  }

  const previousVersion = typeof tracking?.version === 'number' ? tracking.version : 0;
  const version = matchesCurrentState ? previousVersion || 1 : previousVersion + 1;
  const updatedSignal = createSignal({
    ...signal,
    metadata: {
      ...signal.metadata,
      state: {
        ...(isPlainObject(signal.metadata?.state) ? signal.metadata.state : {}),
        id: stateId,
        threadId,
        cacheKey,
        version,
        mode,
      },
    },
  });

  beforeAddSignal?.();
  if (messageList) {
    messageList.addSignal(updatedSignal);
  }
  await writeSignal?.(updatedSignal);

  const updatedAt = new Date().toISOString();
  const updatedActiveSignals = [...activeSignals, updatedSignal];
  const nextTracking: StateSignalTracking = {
    currentCacheKey: cacheKey,
    currentMode: mode,
    version,
    lastSignalId: updatedSignal.id,
    lastSnapshotSignalId: mode === 'snapshot' ? updatedSignal.id : tracking?.lastSnapshotSignalId,
    updatedAt,
    activeCopies: updatedActiveSignals.map(activeSignal => {
      const activeStateMetadata = isPlainObject(activeSignal.metadata?.state) ? activeSignal.metadata.state : {};
      return {
        id: activeSignal.id,
        ...(typeof activeStateMetadata.cacheKey === 'string' ? { cacheKey: activeStateMetadata.cacheKey } : {}),
        ...(activeStateMetadata.mode === 'snapshot' || activeStateMetadata.mode === 'delta'
          ? { mode: activeStateMetadata.mode }
          : {}),
        ...(typeof activeStateMetadata.version === 'number' ? { version: activeStateMetadata.version } : {}),
      };
    }),
  };

  return { skipped: false, signal: updatedSignal, stateId, version, tracking: nextTracking };
}

/**
 * Publishes a state signal with {@link publishStateSignal}, then writes the signal's tracking into the
 * stored thread's latest metadata through `memory.updateThreadMetadata`. Skipped signals write nothing.
 *
 * When the stored thread is gone, the tracking is written only with `createIfMissing`: the caller
 * sets it when storage never had the thread (only the request context had it), so the write creates
 * the row. Otherwise the thread was deleted after it was read, and saving the run's copy would bring
 * it back.
 */
export async function applyStateSignal({
  memory,
  resourceId,
  memoryConfig,
  createIfMissing = false,
  ...args
}: PublishStateSignalArgs & {
  memory: MastraMemory;
  resourceId: string;
  memoryConfig?: MemoryConfigInternal;
  createIfMissing?: boolean;
}): Promise<ApplyStateSignalResult> {
  const result = await publishStateSignal(args);
  if (result.skipped) return result;

  // Merge the tracking into the stored thread's latest metadata. Saving the `thread` read before the
  // signal was computed would write its stale title and metadata back over changes made since, such as
  // a rename.
  const { thread, threadId } = args;
  const updated = await memory.updateThreadMetadata({
    threadId,
    memoryConfig,
    update: latest => ({
      mastra: setStateSignalMetadata(latest.metadata, result.stateId, result.tracking).mastra,
    }),
  });
  if (!updated && createIfMissing) {
    // Only the request context had the thread: saving the run's copy creates the row.
    await memory.saveThread({
      thread: {
        ...thread,
        id: threadId,
        resourceId: thread.resourceId ?? resourceId,
        createdAt: thread.createdAt ?? new Date(),
        updatedAt: result.tracking.updatedAt ? new Date(result.tracking.updatedAt) : new Date(),
        metadata: setStateSignalMetadata(thread.metadata, result.stateId, result.tracking),
      },
      memoryConfig,
    });
  }

  return result;
}

/**
 * The batch of the step that is open on each thread of each memory in this process, until its flush
 * settles. A signal sent after its own step ended joins it, so publications for one state id stay in
 * order across steps instead of an older step's flush replacing a newer publication. Keyed by memory
 * first: two memories may use the same thread id for different threads.
 */
const openBatches = new WeakMap<MastraMemory, Map<string, StateSignalStepBatch>>();

/** Orders batch creation against flushes settling, to tell a consecutive step from an overlapping one. */
let batchSequence = 0;

/**
 * How many state signal batches of `memory` are open, for tests that check none outlives its step.
 *
 * @internal
 */
export function countOpenStateSignalBatches(memory: MastraMemory): number {
  return openBatches.get(memory)?.size ?? 0;
}

/**
 * State-signal tracking of one processor step. The thread is read once, on first use, every signal
 * of the step updates that in-memory copy, and {@link StateSignalStepBatch.flush} writes the
 * changed tracking in one write.
 *
 * @internal Used by `ProcessorRunner.runProcessInputStep`.
 */
export class StateSignalStepBatch {
  readonly #memory: MastraMemory;
  readonly #threadId: string;
  readonly #resourceId: string;
  readonly #memoryConfig?: MemoryConfigInternal;
  readonly #fallbackThread?: Partial<StorageThreadType> & { id: string };
  #load?: Promise<StorageThreadType | null>;
  #thread?: StorageThreadType;
  /** Storage had the thread at some read: if it is gone at the write, it was deleted. */
  #foundInStorage = false;
  readonly #changed = new Map<string, StateSignalTracking>();
  #closed = false;
  #lastWrite: Promise<void> = Promise.resolve();
  #publishing: Promise<void> = Promise.resolve();
  readonly #createdAt = ++batchSequence;
  #settledAt?: number;

  constructor({
    memory,
    threadId,
    resourceId,
    memoryConfig,
    fallbackThread,
  }: {
    memory: MastraMemory;
    threadId: string;
    resourceId: string;
    memoryConfig?: MemoryConfigInternal;
    /** Used when storage does not have the thread, as the unbatched path does. */
    fallbackThread?: Partial<StorageThreadType> & { id: string };
  }) {
    this.#memory = memory;
    this.#threadId = threadId;
    this.#resourceId = resourceId;
    this.#memoryConfig = memoryConfig;
    this.#fallbackThread = fallbackThread;
    let open = openBatches.get(memory);
    if (!open) openBatches.set(memory, (open = new Map()));
    open.set(threadId, this);
  }

  /**
   * The step's thread, read once and shared by the step's processors. Resolves `null` when neither
   * storage nor the request context has it. A failed or empty read is not cached, so the next
   * caller reads again and finds a thread created later in the step.
   */
  getThread(): Promise<StorageThreadType | null> {
    this.#load ??= this.#read().then(
      thread => {
        if (!thread) this.#load = undefined;
        return thread;
      },
      error => {
        this.#load = undefined;
        throw error;
      },
    );
    return this.#load;
  }

  async #read(): Promise<StorageThreadType | null> {
    const stored = await this.#memory.getThreadById({ threadId: this.#threadId });
    if (stored) this.#foundInStorage = true;
    const loaded = stored ?? this.#fallbackThread;
    if (!loaded) return null;
    this.#thread = this.#normalize(loaded);
    return this.#thread;
  }

  /** A full thread for this step's ids from a stored or request-context thread. */
  #normalize(loaded: Partial<StorageThreadType> & { id: string }): StorageThreadType {
    return {
      ...loaded,
      id: this.#threadId,
      resourceId: loaded.resourceId ?? this.#resourceId,
      createdAt: loaded.createdAt ?? new Date(),
      updatedAt: loaded.updatedAt ?? new Date(),
      metadata: loaded.metadata,
    };
  }

  /**
   * Publishes a signal against the step's thread and keeps its tracking for {@link flush}.
   * Resolves `null` when no thread can be loaded.
   *
   * A signal sent after the step ended, by a processor that kept `sendStateSignal` for background
   * work, joins the step open on the same thread with the same memory, if any: it is published
   * against that step's pending tracking and written with it. Otherwise it runs as one task after
   * the batch's previous write: it reads the thread again, publishes against the stored tracking
   * (a later step may have changed it), and writes its own entry through the same merged write.
   * Late signals stay in order and never drop each other's tracking.
   */
  async publish(args: Omit<PublishStateSignalArgs, 'thread' | 'threadId'>): Promise<ApplyStateSignalResult | null> {
    if (this.#closed) {
      const open = openBatches.get(this.#memory)?.get(this.#threadId);
      // Only a step created after this one's write settled has read that write; an overlapping
      // step may hold an older read, so the send takes the late path and reads again.
      if (open && open !== this && this.#settledAt !== undefined && open.#createdAt > this.#settledAt) {
        return open.publish(args);
      }
      return this.#publishLate(args);
    }
    // One publish at a time: each one reads the tracking, streams its signal and advances the
    // tracking before the next starts, so overlapping sends for a state id never share a version.
    const run = this.#publishing.then(() => this.#publishInStep(args));
    this.#publishing = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** {@link publish} inside the step, run one at a time. */
  async #publishInStep(
    args: Omit<PublishStateSignalArgs, 'thread' | 'threadId'>,
  ): Promise<ApplyStateSignalResult | null> {
    const thread = await this.getThread();
    if (!thread) return null;
    const result = await publishStateSignal({ ...args, thread, threadId: this.#threadId });
    if (result.skipped) return result;

    // Mutated in place: callers hold this object and later signals of the step must see this tracking.
    thread.metadata = setStateSignalMetadata(thread.metadata, result.stateId, result.tracking);
    this.#changed.set(result.stateId, result.tracking);
    // The step ended while this signal was being published: write it now.
    if (this.#closed) await this.flush();
    return result;
  }

  /** {@link publish} for a signal sent after the step ended: read, publish and write as one queued task. */
  #publishLate(args: Omit<PublishStateSignalArgs, 'thread' | 'threadId'>): Promise<ApplyStateSignalResult | null> {
    const task = this.#lastWrite
      .catch(() => {})
      .then(async () => {
        const stored = await this.#memory.getThreadById({ threadId: this.#threadId });
        if (stored) {
          this.#foundInStorage = true;
          this.#thread = this.#normalize(stored);
        } else if (!this.#thread && this.#fallbackThread) {
          this.#thread = this.#normalize(this.#fallbackThread);
        }
        // Not found again: keep the step's copy, so the write below still creates a row storage
        // never had (and writes nothing for a thread that was deleted).
        const thread = this.#thread;
        if (!thread) return null;
        const result = await publishStateSignal({ ...args, thread, threadId: this.#threadId });
        if (result.skipped) return result;
        const unsaved = thread.metadata;
        thread.metadata = setStateSignalMetadata(thread.metadata, result.stateId, result.tracking);
        this.#changed.set(result.stateId, result.tracking);
        await this.#write().catch(error => {
          // Not saved: a retry must not find this tracking and skip itself, as on the unbatched path.
          thread.metadata = unsaved;
          throw error;
        });
        return result;
      });
    // The caller gets the task's error; the chain only needs to know it settled.
    this.#lastWrite = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  /**
   * Ends the step and writes the tracking changed since the last flush. No change, no write.
   *
   * The write goes through `memory.updateThreadMetadata`: only the changed `stateSignals` entries
   * are merged into the latest metadata, so metadata another writer saved during the step survives.
   * When the thread does not exist and storage never had it (only the request context did), the
   * step's thread is saved whole through the memory, which creates the row as the unbatched path
   * does. A thread storage had that is gone now was deleted: nothing is written, so it stays deleted.
   *
   * Writes run one after another: a late signal's write waits for the step's write to settle.
   */
  flush(): Promise<void> {
    this.#closed = true;
    const write = this.#lastWrite.catch(() => {}).then(() => this.#write());
    this.#lastWrite = write;
    // Every exit of the step flushes, so the entry goes once the step's tracking is written or failed.
    const leave = () => {
      this.#settledAt ??= ++batchSequence;
      const open = openBatches.get(this.#memory);
      if (open?.get(this.#threadId) === this) open.delete(this.#threadId);
    };
    write.then(leave, leave);
    return write;
  }

  async #write(): Promise<void> {
    const thread = this.#thread;
    if (!thread || this.#changed.size === 0) return;
    const changed = Object.fromEntries(this.#changed);
    this.#changed.clear();

    // The memory decides where its threads live and how to update them: its storage's atomic
    // update for `Memory`, a read and a whole save for any other memory.
    // No resourceId: a thread moved to another resource during the step keeps its new owner and
    // still gets the tracking. `null` then only means the thread does not exist.
    const updated = await this.#memory.updateThreadMetadata({
      threadId: thread.id,
      memoryConfig: this.#memoryConfig,
      update: latest => {
        const mastra = isPlainObject(latest.metadata?.mastra) ? latest.metadata.mastra : {};
        const stateSignals = isPlainObject(mastra.stateSignals) ? mastra.stateSignals : {};
        // The patch is merged shallowly at the top level, so return the whole `mastra` key.
        return { mastra: { ...mastra, stateSignals: { ...stateSignals, ...changed } } };
      },
    });
    if (updated || this.#foundInStorage) return;

    // Storage never had the thread (only the request context had it): saving the step's copy, which
    // holds this tracking, creates the row as the unbatched path does.
    await this.#memory.saveThread({
      thread: { ...thread, updatedAt: new Date() },
      memoryConfig: this.#memoryConfig,
    });
  }
}
