import { AsyncLocalStorage } from 'node:async_hooks';
import type { PubSub } from '../../events/pubsub';
import { currentRunGeneration } from '../../storage/run-fencing';
import type { ExecutionFence } from '../durable/execution-fence';
import { claimStoredSignals, CONSUMED_SIGNAL_IDS_KEY } from '../durable/stored-signal-drain';
import type { EnteringRun, ThreadTurnMode } from '../durable/thread-hold/thread-turn';
import type { CreatedAgentSignal } from '../signals';
import type { ThreadSignalsStore } from '../stored-signals';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import type { ThreadRelease } from '../thread-stream-runtime';
import type { ThreadEntry, ThreadHold } from './thread-hold';

/** One run of a plain agent on a thread that storage holds: its run claim, its thread and the stored messages it read. */
export class StoredPlainRun {
  #entry?: ThreadEntry;
  #signalsStore?: ThreadSignalsStore;
  #consumedIds: string[] = [];
  #claimLost = new AbortController();
  #stopSignal?: AbortSignal;
  #isReleased = false;
  #isShuttingDown = false;
  #isTranscriptFixed = false;
  readonly #inCallerContext = AsyncLocalStorage.snapshot();
  /** Why the run did not get its thread. The workflow step that asks for the thread loses the type of an error. */
  enterError: unknown;

  constructor(
    private readonly hold: ThreadHold,
    private readonly run: EnteringRun,
    private readonly pubsub: PubSub | undefined,
    /** `false` for a run that the run on the thread started itself. */
    readonly needsThread: boolean,
  ) {
    this.fence.onLost(error => {
      const isStopped = this.#stopSignal?.aborted;
      if (!isStopped) this.#claimLost.abort(error);
    });
  }

  /** Aborts when the run loses its claim before anyone stopped it. */
  get claimLost(): AbortSignal {
    return this.#claimLost.signal;
  }

  /** `signal`, which now also stops the run when it loses its claim: another run may have its thread then. */
  abortSignalWith(signal: AbortSignal | undefined): AbortSignal {
    this.#stopSignal = signal;
    return signal ? AbortSignal.any([signal, this.#claimLost.signal]) : this.#claimLost.signal;
  }

  get fence(): ExecutionFence {
    return this.run.executionFence;
  }

  /** Set once the run has its thread. A read-only run never takes it, nor one with `needsThread: false`. */
  get signalsStore(): ThreadSignalsStore | undefined {
    return this.#signalsStore;
  }

  get registration() {
    return {
      hold: this.hold,
      signalsStore: this.#signalsStore,
      generation: this.fence.generation,
      threadRelease: this.#threadRelease(),
    };
  }

  #threadRelease(): ThreadRelease {
    const isReleased = () => this.#isReleased;
    return {
      release: () => this.release('ended'),
      released: this.fence.whenSettled,
      get isReleased() {
        return isReleased();
      },
      prepareShutdown: () => (this.#isShuttingDown = true),
      abandon: () => this.fence.abandon(),
    };
  }

  /** Resolves once the run has its thread, with whether another run had it first. */
  async enter(mode: ThreadTurnMode): Promise<boolean> {
    try {
      // The thread is taken inside this run's own fence, where the fence of a run that started it is out of sight.
      const wasStartedBy = (runId: string) => this.#inCallerContext(() => currentRunGeneration(runId) !== undefined);
      this.#entry = await this.hold.entryFor({ ...this.run, wasStartedBy }, mode);
      const hadToWait = (await this.#entry?.enter()) ?? false;
      this.#signalsStore = this.hold.signalsStore;
      return hadToWait;
    } catch (error) {
      this.enterError = error;
      throw error;
    }
  }

  get consumedSignalIds(): string[] {
    return [...this.#consumedIds];
  }

  /** The run already has these messages, so reading the stored ones must not return them. */
  addInput(messageIds: string[]): void {
    this.#consumedIds.push(...messageIds);
  }

  /** For a run whose time ran out, as its transcript is taken: a message that it gets later is for the next run. */
  fixTranscript(): void {
    this.#isTranscriptFixed = true;
  }

  /** The messages sent to this run since it last asked. */
  async takeSignals(scope?: 'pending' | 'pre-run'): Promise<CreatedAgentSignal[]> {
    const { runId, runFence } = this.fence;
    const queue = this.#signalsStore;
    // Messages sent before the run was registered are still in memory, or on their way to storage.
    const queuedHere = agentThreadStreamRuntime.drainPendingSignals(runId, this.pubsub, scope);
    // A stopped run leaves them for the next one.
    const isStopped = () =>
      this.#isTranscriptFixed ||
      this.run.abortSignal?.aborted ||
      agentThreadStreamRuntime.isRunAborted(runId, this.pubsub);
    if (!queue || isStopped()) return queuedHere;

    try {
      await agentThreadStreamRuntime.storedSignalWritesSettled(queue, this.pubsub);
      // Most model calls find nothing, and a read costs less than the write that takes messages.
      const waiting = await queue.store.listPendingSignals({ threadId: queue.threadId });
      if (waiting.length === 0) return queuedHere;

      const consumed = this.#consumedIds;
      const { signals, state } = await claimStoredSignals({
        queue,
        runId,
        consumed,
        logger: this.run.logger,
        fence: runFence,
      });
      // Stopped meanwhile. Not consumed, so closing the run gives them back.
      if (isStopped()) return queuedHere;
      this.#consumedIds = state[CONSUMED_SIGNAL_IDS_KEY];
      return [...queuedHere, ...signals];
    } catch (error) {
      // They stay stored, so the next read gets them.
      this.run.logger?.warn?.('Could not read the stored messages of a run', { runId, error });
      return queuedHere;
    }
  }

  /** A stop before or during `save` gives the thread back at once, in case the save hangs. */
  async whileSavingReply<T>(save: () => Promise<T>): Promise<T> {
    const { abortSignal } = this.run;
    const onStop = () => {
      // A shutdown waits for the save, but not for long.
      if (!this.#isShuttingDown) void this.release('ended');
    };
    if (abortSignal?.aborted) onStop();
    abortSignal?.addEventListener('abort', onStop, { once: true });
    try {
      return await save();
    } finally {
      abortSignal?.removeEventListener('abort', onStop);
    }
  }

  /**
   * Gives up the run claim, and with `ended` also the thread. A parked run keeps its thread until it is resumed or
   * another run takes over. Only the first call counts.
   */
  async release(outcome: 'ended' | 'parked'): Promise<void> {
    if (this.#isShuttingDown) await this.#leaveForShutdown(outcome);
    else {
      await this.fence.settle(async () => {
        if (outcome === 'ended') await this.#leaveThread();
      });
    }
    this.#isReleased = true;
  }

  /** After a normal end, storage takes late writes, such as a tool's that ignores its abort. */
  async #leaveForShutdown(outcome: 'ended' | 'parked'): Promise<void> {
    if (outcome === 'ended') await this.fence.run(() => this.#leaveThread());
    await this.fence.abandon();
  }

  /**
   * For a parked run that is not resumed any more. `whileClaimed` runs before another run can have the thread. Resolves
   * whether the thread was given back.
   */
  async closeParked(whileClaimed: () => Promise<unknown>): Promise<boolean> {
    this.#signalsStore = this.hold.signalsStore;
    let hasLeft = false;
    await this.fence.settle(async () => {
      await whileClaimed();
      hasLeft = await this.#leaveThread();
    });
    return hasLeft;
  }

  async #leaveThread(): Promise<boolean> {
    if (!this.#signalsStore) return true;

    const { store, threadId } = this.#signalsStore;
    const { runId, runFence } = this.fence;
    try {
      await store.closeSignalRun({ threadId, runId, consumedIds: this.#consumedIds, fence: runFence });
      return true;
    } catch (error) {
      // The next run finds the thread with an ended run and takes it over.
      this.run.logger?.warn?.('Could not give back the thread of an ended run', { runId, error });
      return false;
    }
  }

  /** For a run that failed before it was registered. A stored message it started with waits again. */
  async abandonStart(): Promise<void> {
    await this.fence.settle(async () => {
      await this.#entry?.leave().catch(error => {
        this.run.logger?.warn?.('Could not give back the thread of a run that failed to start', { error });
      });
    });
  }

  /** For a resume that is not registered: it failed and leaves the run parked, or it came from `resumeGenerate()`. */
  async releaseUnregistered(outcome: 'ended' | 'parked'): Promise<void> {
    await this.release(outcome);
    await this.#entry?.wakeWaitingTurns().catch(error => {
      // They look at the thread every 15 s anyway.
      this.run.logger?.warn?.('Could not tell other servers that a thread is free', { error });
    });
  }
}
