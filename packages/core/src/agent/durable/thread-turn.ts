import { AsyncLocalStorage } from 'node:async_hooks';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import type { IMastraLogger } from '../../logger';
import type { Mastra } from '../../mastra';
import type { WorkflowsStorage } from '../../storage';
import { currentRunGeneration } from '../../storage/run-fencing';
import type { RunFence } from '../../storage/run-fencing';
import { AgentThreadLeaseConflictError } from '../thread-stream-runtime';
import { RECOVER_RUN_NOT_ACTIVE_ERROR_ID } from './constants';
import { DurableExecutionFenceError, EXECUTION_ABANDONED_ERROR_ID, EXECUTION_LEASE_TTL_MS } from './execution-fence';
import type { ExecutionFence } from './execution-fence';
import { untilAborted } from './run-registry';
import type { AdmissionAnswer, SignalRunAdmissionStore, StoredStartInput } from './thread-admission';
import { loadConsumedSignalIds, loadLoopSnapshot, loadThreadHolder, stoppedStatus } from './thread-holder';
import type { ThreadHolder } from './thread-holder';

// TEMP: until the callers use `ThreadHold`.
type ThreadIdentity = { threadId: string; resourceId: string };
export type ThreadAdmitter = (thread: ThreadIdentity) => Promise<void>;
export interface ThreadAdmissionRun extends EnteringRun {
  admissionStore: () => AdmissionAnswer;
  waitForHolder: (thread: ThreadIdentity, runId: string, live: boolean) => Promise<unknown>;
}
// END TEMP

export type ThreadTurnMode = 'start' | 'resume' | 'recovery';

/** A run that needs its thread before it continues. */
export interface EnteringRun {
  executionFence: ExecutionFence;
  /** Resolves `false` when this process can't recover the run. */
  recoverHolder: (runId: string, agentId: string) => Promise<boolean>;
  abortSignal?: AbortSignal;
  logger?: IMastraLogger;
  storedInput?: StoredStartInput;
}

export interface ThreadTurnOptions extends EnteringRun {
  thread: { threadId: string; resourceId: string };
  mode: ThreadTurnMode;
  /** Resolves when the holder ends or parks. `holderIsLive`: its run claim was live when it was read. */
  waitForHolder: (holderRunId: string, holderIsLive: boolean) => Promise<unknown>;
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

  constructor(private readonly options: ThreadTurnOptions) {}

  /** Resolves once the run holds the thread. An aborted run still gets a free thread, but never takes one over. */
  async take(): Promise<void> {
    const { abortSignal, mastra, agentId, fence } = this.options;
    let result = await this.#tryTake();

    while (!result.acquired) {
      abortSignal?.throwIfAborted();

      // No holder: the thread was given back while the store answered.
      if (result.holder !== null) {
        const tookOver = await this.#passHolder(result.holder);
        if (tookOver) return;
      }

      // A stopping server would hold the thread without answering.
      if (mastra?.__shuttingDown) {
        const details = { agentId, runId: fence.runId, executionId: fence.ownerId };
        throw new DurableExecutionFenceError(EXECUTION_ABANDONED_ERROR_ID, details);
      }

      result = await this.#tryTake();
    }
  }

  async #tryTake(predecessor?: { fence: RunFence; consumedIds: string[] }) {
    const { store, thread, fence, mode, storedInput } = this.options;

    const result = await store.tryAdmitSignalRun({
      ...thread,
      fence,
      predecessor,
      resume: mode === 'resume',
      inputIds: storedInput && [storedInput.signal.id],
    });

    if (storedInput && !result.acquired && result.inputGone) {
      storedInput.gone = true;
      throw this.#conflictWith(result.holder ?? 'no run', 'input-gone');
    }

    return result;
  }

  /** Resolves `true` when this run took the thread over, `false` when it should try again. */
  async #passHolder(holderRunId: string): Promise<boolean> {
    const { mode, workflowsStore, waitForHolder, abortSignal, recoversCrashedHolders } = this.options;
    if (mode === 'recovery') throw this.#conflictWith(holderRunId, 'held-by-another-run');

    // A tool of the holder started this run. The holder waits for its tool, so waiting here would never end.
    const startedByHolder = currentRunGeneration(holderRunId) !== undefined;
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
      case 'ended':
      case 'abandoned-before-checkpoint':
        tookOver = await this.#takeOver(holder);
        break;
    }

    if (tookOver) return true;

    await untilAborted(waitForHolder(holderRunId, holder.status === 'live'), abortSignal);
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
      if (stoppedStatus(snapshot) !== status) return false;

      const consumedIds = snapshot ? await loadConsumedSignalIds(workflowsStore, snapshot) : [];
      const reason = status === 'crashed' ? 'stopped-unrecovered' : status;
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

  #conflictWith(holderRunId: string, reason: 'held-by-another-run' | 'nested' | 'input-gone'): Error {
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
