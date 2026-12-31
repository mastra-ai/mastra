import { AsyncLocalStorage } from 'node:async_hooks';
import { ErrorCategory, ErrorDomain, MastraError } from '../../../error';
import type { IMastraLogger } from '../../../logger';
import type { Mastra } from '../../../mastra';
import type { WorkflowsStorage } from '../../../storage';
import { currentRunGeneration } from '../../../storage/run-fencing';
import type { RunFence } from '../../../storage/run-fencing';
import { readQueuedTurn } from '../../queued-turn';
import type { CreatedAgentSignal } from '../../signals';
import { AgentThreadLeaseConflictError, SignalAlreadyAnsweredError } from '../../thread-stream-runtime';
import { RECOVER_RUN_NOT_ACTIVE_ERROR_ID } from '../constants';
import { DurableExecutionFenceError, EXECUTION_ABANDONED_ERROR_ID, EXECUTION_LEASE_TTL_MS } from '../execution-fence';
import type { ExecutionFence } from '../execution-fence';
import { untilAborted } from '../run-registry';
import { RepeatedWakeSignal } from './repeated-wake-signal';
import {
  loadConsumedSignalIds,
  loadLoopSnapshot,
  loadPlainConsumedSignalIds,
  loadStoppedStatus,
  loadThreadHolder,
} from './saved-run';
import type { ThreadHolder } from './saved-run';
import type { SignalRunAdmissionStore, StoredStartInput } from './thread-store-lookup';

export type ThreadTurnMode = 'start' | 'resume' | 'recovery';

/** A run that needs its thread before it continues. */
export interface EnteringRun {
  executionFence: ExecutionFence;
  /** Resolves `false` when this process can't recover the run. */
  recoverHolder: (runId: string, agentId: string) => Promise<boolean>;
  abortSignal?: AbortSignal;
  logger?: IMastraLogger;
  storedInput?: StoredStartInput;
  /** The signal this run was woken for. */
  wakeSignal?: CreatedAgentSignal;
  /** Whether `runId` made the call that started this run. For runs that ask for the thread inside their own fence. */
  wasStartedBy?: (runId: string) => boolean;
}

export interface ThreadTurnOptions extends EnteringRun {
  thread: { threadId: string; resourceId: string };
  mode: ThreadTurnMode;
  /**
   * Resolves when the holder ends or parks, with the final status it announced, if that was heard.
   * `holderIsLive`: its run claim was live when it was read.
   */
  waitForHolder: (holderRunId: string, holderIsLive: boolean) => Promise<string | undefined>;
  /** Whether a parked holder waits for the user's next message, not for an approval. */
  waitsForNextMessage: (holderRunId: string) => Promise<boolean>;
  fence: RunFence;
  store: SignalRunAdmissionStore;
  workflowsStore: WorkflowsStorage;
  mastra: Mastra | undefined;
  agentId: string;
  recoversCrashedHolders: boolean;
}

// Captured at load: a recovery must not inherit the context of the run that asked for it.
const runOutsideCallerContext = AsyncLocalStorage.snapshot();

/** One run's turn on its thread. It waits for the run that holds the thread, has it recovered, or takes over. */
export class ThreadTurn {
  readonly #notRecoverableHere = new Set<string>();
  readonly #wakeSignal: RepeatedWakeSignal | undefined;
  /** The run this one waits for, until another run or none has the thread. */
  #waitedFor?: { runId: string; endStatus?: string };
  holdsThread = false;

  constructor(private readonly options: ThreadTurnOptions) {
    const { wakeSignal, store, thread } = options;
    this.#wakeSignal = wakeSignal && new RepeatedWakeSignal(store, thread.threadId, wakeSignal);
  }

  /**
   * Resolves once the run holds the thread, with whether another run had it first. An aborted run still gets a free
   * thread, but never takes one over. Rejects when a run it waited for took its wake signal, sent again meanwhile.
   */
  async take(): Promise<boolean> {
    const { abortSignal, mastra, agentId, fence, storedInput, store, thread } = this.options;
    // Every server starts a queued message under the same run id. The store admits a run that has the thread already
    // without looking at the message, so another server's start would pass for this one.
    if (storedInput && (await store.getSignalRun({ threadId: thread.threadId })) === fence.runId) {
      storedInput.gone = true;
      throw this.#conflictWith(fence.runId, 'input-gone');
    }
    let result = await this.#tryTake();
    const wasTaken = !result.acquired;
    this.holdsThread = result.acquired;

    while (!result.acquired) {
      abortSignal?.throwIfAborted();

      // No holder: the thread was given back while the store answered.
      if (result.holder !== null) {
        if (result.holder !== this.#waitedFor?.runId) await this.#stopIfSignalWasTaken();

        this.holdsThread = await this.#passHolder(result.holder);
        if (this.holdsThread) break;
      }

      // A stopping server would hold the thread without answering.
      if (mastra?.__shuttingDown) {
        const details = { agentId, runId: fence.runId, executionId: fence.ownerId };
        throw new DurableExecutionFenceError(EXECUTION_ABANDONED_ERROR_ID, details);
      }

      result = await this.#tryTake();
      this.holdsThread = result.acquired;
    }

    await this.#stopIfSignalWasTaken();
    return wasTaken;
  }

  /** Called when the thread has left the run this one waited for. */
  async #stopIfSignalWasTaken(): Promise<void> {
    const left = this.#waitedFor;
    this.#waitedFor = undefined;
    if (!left || !(await this.#wakeSignal?.wasTakenBy(left.endStatus))) return;

    throw new SignalAlreadyAnsweredError(this.options.fence.runId, left.runId);
  }

  async #tryTake(predecessor?: { fence: RunFence; consumedIds: string[] }) {
    const { store, thread, fence, mode, storedInput } = this.options;
    // Messages with a turn of their own stay queued, so they can still be cancelled while this run has the thread.
    const holdsWaitingRows = mode === 'resume' || (mode === 'start' && (await this.#hasQueuedTurns()));

    const result = await store.tryAdmitSignalRun({
      ...thread,
      fence,
      predecessor,
      resume: holdsWaitingRows,
      inputIds: storedInput && [storedInput.signal.id],
    });

    if (storedInput && !result.acquired && result.inputGone) {
      storedInput.gone = true;
      throw this.#conflictWith(result.holder ?? 'no run', 'input-gone');
    }

    return result;
  }

  /** A failed read, or a message stored right after it, is safe: a run never consumes a row with its own turn. */
  async #hasQueuedTurns(): Promise<boolean> {
    const { store, thread } = this.options;
    const rows = await store.listPendingSignals({ threadId: thread.threadId }).catch(() => []);
    return rows.some(row => readQueuedTurn(row) !== undefined);
  }

  /** Resolves `true` when this run took the thread over, `false` when it should try again. */
  async #passHolder(holderRunId: string): Promise<boolean> {
    const { mode, workflowsStore, waitForHolder, abortSignal, recoversCrashedHolders } = this.options;
    const { storedInput, waitsForNextMessage } = this.options;
    if (mode === 'recovery') throw this.#conflictWith(holderRunId, 'held-by-another-run');

    // A tool of the holder started this run. The holder waits for its tool, so waiting here would never end.
    const startedByHolder = currentRunGeneration(holderRunId) !== undefined || this.options.wasStartedBy?.(holderRunId);
    if (startedByHolder) throw this.#conflictWith(holderRunId, 'nested');

    const holder = await loadThreadHolder(workflowsStore, holderRunId);
    let tookOver = false;

    switch (holder.status) {
      case 'live':
        break;

      case 'crashed':
        if (recoversCrashedHolders && !this.#notRecoverableHere.has(holderRunId)) {
          const recovered = await untilAborted(this.#recover(holderRunId, holder.agentId), abortSignal);
          if (recovered) break;

          this.#notRecoverableHere.add(holderRunId);
          return false;
        }
        tookOver = await this.#takeOver(holder);
        break;

      case 'parked':
        // A stored message waits for an approval. The end of the parked run starts its turn.
        if (storedInput && !(await waitsForNextMessage(holderRunId))) {
          storedInput.deferred = true;
          throw this.#conflictWith(holderRunId, 'parked');
        }
        tookOver = await this.#takeOver(holder);
        break;

      case 'ended':
      case 'abandoned-before-checkpoint':
        tookOver = await this.#takeOver(holder);
        break;
    }

    if (tookOver) {
      // The end of the others was not heard, so what they saved tells how it went.
      const endStatus = { crashed: 'failed', parked: 'suspended' }[holder.status as string];
      if (this.#waitedFor && endStatus) this.#waitedFor.endStatus = endStatus;
      return true;
    }

    this.#waitedFor ??= { runId: holderRunId };
    const endStatus = await untilAborted(waitForHolder(holderRunId, holder.status === 'live'), abortSignal);
    // The run can still hold the thread just after it announced its end. The next wait then hears nothing.
    this.#waitedFor.endStatus = endStatus ?? this.#waitedFor.endStatus;
    return false;
  }

  async #recover(runId: string, agentId: string): Promise<boolean> {
    const { thread, recoverHolder, logger } = this.options;
    const details = { threadId: thread.threadId, holder: runId };
    logger?.info?.('Recovering the crashed signal run of a thread', details);

    try {
      return await runOutsideCallerContext(() => recoverHolder(runId, agentId));
    } catch (error) {
      logger?.warn?.('Could not recover the crashed signal run of a thread', { ...details, error });
      // The failure may be temporary, so the run waits and looks again instead of taking over.
      return true;
    }
  }

  /** Resolves `false` when another run is taking over, or when the holder continued after all. */
  async #takeOver({ runId, generation, status }: ThreadHolder): Promise<boolean> {
    const { store, workflowsStore, fence, thread, abortSignal, logger } = this.options;
    // The caller may have aborted while the holder was read.
    abortSignal?.throwIfAborted();

    const { ownerId } = fence;
    const claim = await workflowsStore.claimRunOwnership({
      runId,
      ownerId,
      leaseMs: EXECUTION_LEASE_TTL_MS,
      expectedGeneration: generation,
    });
    if (!claim.acquired) return false;

    const holderFence: RunFence = { runId, generation: claim.record.generation, ownerId };
    try {
      // Before the snapshot is read, so the holder can't consume a signal that the snapshot misses.
      await store.raiseRunFence(holderFence);
      const snapshot = await loadLoopSnapshot(workflowsStore, runId);
      const statusNow = await loadStoppedStatus(workflowsStore, runId, snapshot);
      if (statusNow !== status) return false;

      const consumedIds = await (snapshot
        ? loadConsumedSignalIds(workflowsStore, snapshot)
        : loadPlainConsumedSignalIds(workflowsStore, runId));
      const reason = status === 'crashed' ? 'stopped-unrecovered' : status;
      // Or meanwhile. The holder is untouched until the write below.
      abortSignal?.throwIfAborted();
      logger?.info?.('Retiring the signal run of a thread', { threadId: thread.threadId, holder: runId, reason });

      // Unknown ids count as not consumed: getting a signal twice is better than losing it.
      const result = await this.#tryTake({ fence: holderFence, consumedIds: consumedIds ?? [] });
      return result.acquired;
    } finally {
      // The holder may never run again. Only a retired fence is ever deleted, and it still blocks older writes.
      await Promise.all([
        workflowsStore.releaseRunOwnership(holderFence).catch(() => false),
        store.retireRunFence(holderFence).catch(() => false),
      ]);
    }
  }

  #conflictWith(holderRunId: string, reason: 'held-by-another-run' | 'nested' | 'parked' | 'input-gone'): Error {
    const { fence, thread, logger } = this.options;
    logger?.debug?.('Thread admission refused', { threadId: thread.threadId, holder: holderRunId, reason });
    if (reason !== 'held-by-another-run') return new AgentThreadLeaseConflictError(fence.runId, holderRunId);

    return new MastraError({
      id: RECOVER_RUN_NOT_ACTIVE_ERROR_ID,
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text: `Run ${fence.runId} was not recovered: run ${holderRunId} holds thread ${thread.threadId}`,
    });
  }
}
