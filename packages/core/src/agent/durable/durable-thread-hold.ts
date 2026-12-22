import { reachesOtherProcesses } from '../../events/reach';
import type { EventCallback } from '../../events/types';
import type { WorkflowRunStatus } from '../../workflows/types';
import { AGENT_LEASE_RENEW_INTERVAL_MS, AGENT_LEASE_TTL_MS } from '../run-ownership';
import { resumesWithNextMessage } from '../suspended-run-snapshot';
import { agentUsesStorage, LeaseThreadHold } from '../thread-hold';
import type {
  AnnouncedRun,
  HolderAnswer,
  ThreadEntry,
  ThreadHold,
  ThreadHoldOptions,
  ThreadMessage,
} from '../thread-hold';
import { AgentThreadLeaseConflictError } from '../thread-stream-runtime';
import { agentThreadStreamTopicForKey } from '../thread-stream-topic';
import { isRunRegisteredOnBus } from './run-registry';
import type { AdmissionAnswer, SignalRunAdmissionStore } from './thread-admission';
import { ThreadTurn } from './thread-turn';
import type { EnteringRun, ThreadTurnMode } from './thread-turn';

export interface DurableThreadHoldOptions extends ThreadHoldOptions {
  /** Asked again after a failure. */
  findStore: () => AdmissionAnswer;
  recoversCrashedHolders: () => boolean;
}

/** Durable agents hold a thread through its row in memory storage, or with the lease when their store can't do that. */
export class DurableThreadHold implements ThreadHold {
  /** What storage said last. Without a store, runs take the lease. */
  #answer?: { store: SignalRunAdmissionStore | undefined } | 'failed';
  /** Set while storage is asked. */
  #asking?: Promise<SignalRunAdmissionStore | undefined>;
  readonly #leased: LeaseThreadHold;

  /** Without an `answer`, storage is asked when a caller needs to know. */
  constructor(
    private readonly options: DurableThreadHoldOptions,
    answer: AdmissionAnswer,
  ) {
    this.#leased = new LeaseThreadHold(options);

    if (answer instanceof Promise) {
      this.#asking = this.#ask(answer);
      // A caller that needs the answer asks for it.
      this.#asking.catch(() => {});
    } else if (answer) {
      this.#answer = { store: answer };
    }
  }

  get usesLease(): boolean {
    if (!this.#answer) {
      throw new Error('Storage has not said yet how this thread is held. Await `hold.settle()` first.');
    }
    return this.#answer === 'failed' || this.#answer.store === undefined;
  }

  settle(): Promise<void> | undefined {
    const isKnown = this.#answer !== undefined && this.#answer !== 'failed';
    if (isKnown) return undefined;

    return this.#findStore().then(
      () => {},
      () => {},
    );
  }

  /** Resolves `undefined` when the lease holds the thread. Rejects when storage fails, and asks it again next time. */
  async #findStore(): Promise<SignalRunAdmissionStore | undefined> {
    if (this.#answer && this.#answer !== 'failed') return this.#answer.store;

    this.#asking ??= this.#ask(this.options.findStore());
    return this.#asking;
  }

  async #ask(answer: AdmissionAnswer): Promise<SignalRunAdmissionStore | undefined> {
    try {
      const store = await answer;
      this.#answer = { store };
      return store;
    } catch (error) {
      // Starts go on with the lease.
      this.#answer = 'failed';
      throw error;
    } finally {
      this.#asking = undefined;
    }
  }

  async activeRun(): Promise<string | undefined> {
    const store = await this.#findStore();
    if (!store) return this.#leased.activeRun();

    const holder = await this.options.runtime.withinGrace(
      this.#readHolder(store),
      AGENT_LEASE_RENEW_INTERVAL_MS,
      undefined,
    );
    return holder?.runId;
  }

  async #readHolder(store: SignalRunAdmissionStore): Promise<{ runId: string; status: WorkflowRunStatus } | undefined> {
    const { runtime, thread, agent } = this.options;

    // A failed read counts as a free thread: a new run asks again before it takes the thread.
    const runId = await store.getSignalRun({ threadId: thread.threadId }).catch(() => null);
    if (!runId) return undefined;

    const claim = await runtime.readRunClaimInTime({ agent, runId });
    if (claim === 'live') return { runId, status: 'running' };

    // Read after the claim: a run saves that it parked before it releases its claim.
    const status = await runtime.readStoredRunStatus(agent, runId);
    return status === 'suspended' || status === 'waiting' ? { runId, status } : undefined;
  }

  async runToStop(): Promise<string | undefined> {
    let store: SignalRunAdmissionStore | undefined;
    try {
      store = await this.#findStore();
    } catch (error) {
      // The run can have started on the lease. If it did not, nobody knows which run to stop.
      const leasedRunId = await this.#leased.runToStop();
      if (!leasedRunId) throw error;
      return leasedRunId;
    }
    if (!store) return this.#leased.runToStop();

    const { pubsub, threadId, resourceId } = this.options.thread;
    const [stored, runId] = await Promise.all([store.getThreadById({ threadId }), store.getSignalRun({ threadId })]);
    if (stored?.resourceId !== resourceId || !runId) return undefined;

    // An in-process bus reaches the run only when the run is on that bus too.
    const isReachable = reachesOtherProcesses(pubsub) || isRunRegisteredOnBus(runId, pubsub);
    return isReachable ? runId : this.#leased.runToStop();
  }

  async holdsThread(run: AnnouncedRun): Promise<boolean> {
    const { runtime, agent, memory, thread } = this.options;
    const { runId } = run;

    let store: SignalRunAdmissionStore | undefined;
    let storageFailed = false;
    try {
      store = await this.#findStore();
    } catch {
      storageFailed = true;
    }
    if (!store && !storageFailed) return this.#leased.holdsThread(run);

    if (!run.hasClaim) {
      // Agents that use storage announce a run without a claim only to show a saved signal.
      const onlyShowsSignal = await agentUsesStorage(run.agentId, agent, memory);
      return onlyShowsSignal ? false : this.#leased.holdsThread(run);
    }

    if (store) {
      // Read before the claim: past turns that are heard again stop here, so their claims are never read.
      const read = store.getSignalRun({ threadId: thread.threadId }).catch(() => null);
      const holder = await runtime.withinGrace(read, AGENT_LEASE_RENEW_INTERVAL_MS, null);
      if (holder !== runId) return false;
    }

    const claim = await runtime.readRunClaimInTime({ agent, runId });
    return claim === 'live';
  }

  async sendToHolder(message: ThreadMessage): Promise<HolderAnswer | undefined> {
    const store = await this.#findStore().catch(() => undefined);
    if (!store) return undefined;

    const { runtime, thread, agent } = this.options;
    const { signal, queued, scopes, onlyRunId, ifActive } = message;
    const holderRunId = message.holderRunId ?? (await this.#runForNextMessage(store));
    if (!holderRunId) return undefined;

    if (onlyRunId && onlyRunId !== holderRunId) return { holderRunId, accepted: { action: 'discard' } };

    if (ifActive !== 'deliver') {
      const saves = ifActive === 'persist' && !signal.transient;
      return { holderRunId, accepted: { action: saves ? 'persist' : 'discard' } };
    }

    // That run's scopes are unknown here, so a signal that names scopes waits for its end.
    if (scopes !== undefined) {
      return { holderRunId, accepted: { action: 'blocked', reason: 'scope-mismatch', runId: holderRunId } };
    }

    const stored = await runtime.storeSignalForRun(thread, agent, store, { runId: holderRunId, signal, queued });
    if (stored) return { holderRunId, accepted: { action: 'deliver', runId: holderRunId } };

    // A caller that was told the holder has no turn of its own to start.
    if (!message.holderRunId) return undefined;
    return { holderRunId, accepted: { action: 'blocked', reason: 'thread-blocked', runId: holderRunId } };
  }

  /** A run parked until the next message is not one: a new turn answers it, and its process may be gone. */
  async #runForNextMessage(store: SignalRunAdmissionStore): Promise<string | undefined> {
    const holder = await this.#readHolder(store);
    if (holder?.status !== 'suspended') return holder?.runId;

    // A failed read starts a new turn.
    const parkedUntilMessage = await resumesWithNextMessage(this.options.agent, holder.runId).catch(() => true);
    return parkedUntilMessage ? undefined : holder.runId;
  }

  async waitForRun(runId: string, untilSuspended = false): Promise<'ended' | 'suspended'> {
    let store: SignalRunAdmissionStore | undefined;
    try {
      store = await this.#findStore();
      if (!store) return this.#leased.waitForRun(runId, untilSuspended);
    } catch {
      // The run's events and its claim still end the wait.
    }

    return new RemoteRunWait(this.options, { runId, store, untilSuspended }).finish();
  }

  async reserve(runId: string, fromRunId?: string, fromOwner?: string) {
    const store = await this.#findStore().catch(() => undefined);
    if (!store) return this.#leased.reserve(runId, fromRunId, fromOwner);

    if (fromRunId) this.options.runtime.leaveStoredThread(this.options.thread, fromRunId);
    return { acquired: true, owner: runId };
  }

  async entryFor(run: EnteringRun, mode: ThreadTurnMode): Promise<ThreadEntry | undefined> {
    const { runtime, thread, agent, recoversCrashedHolders } = this.options;
    const { threadId, resourceId } = thread;
    const { runId, runFence: fence } = run.executionFence;
    // Without a fence nothing could stop this run's late writes, so it takes the lease.
    if (!fence || !resourceId) return undefined;

    const store = await this.#findStore();
    if (!store) return undefined;

    const mastra = agent.getMastraInstance();
    const workflowsStore = await mastra?.getStorage()?.getStore('workflows');
    // Can't happen: a store is only found next to a workflows store that claims runs.
    if (!workflowsStore) throw new AgentThreadLeaseConflictError(runId, 'an unknown run');

    const turn = new ThreadTurn({
      ...run,
      thread: { threadId, resourceId },
      mode,
      fence,
      store,
      workflowsStore,
      mastra,
      agentId: agent.id,
      recoversCrashedHolders: recoversCrashedHolders(),
      waitForHolder: (holderRunId, holderIsLive) => {
        const { abortSignal } = run;
        const target = { runId: holderRunId, store, refused: { holderIsLive }, abortSignal };
        const wait = new RemoteRunWait(this.options, target);
        return runtime.whileAwaiting(thread, runId, holderRunId, wait.finish());
      },
    });

    let hasEntered = false;
    return {
      hold: this,
      enter: async () => {
        await turn.take();
        hasEntered = true;
      },
      leave: async () => {
        if (!hasEntered) return;
        // Nothing was consumed, so a stored message this run took waits again.
        await store.closeSignalRun({ threadId, runId, consumedIds: [], fence });
        await runtime.announceUnstartedRun(thread, runId);
      },
    };
  }

  giveBack(runId: string, owner?: string): void {
    if (!this.#answer) {
      void this.settle()?.then(() => this.giveBack(runId, owner));
    } else if (this.usesLease) {
      this.#leased.giveBack(runId, owner);
    } else {
      this.options.runtime.leaveStoredThread(this.options.thread, runId);
    }
  }
}

interface RemoteRunWaitTarget {
  runId: string;
  /** Without it, only the run's events and its claim end the wait. */
  store: SignalRunAdmissionStore | undefined;
  untilSuspended?: boolean;
  /** Set when storage just refused a run because `runId` holds the thread. */
  refused?: { holderIsLive: boolean };
  /** Ends the wait when the caller gives up. */
  abortSignal?: AbortSignal;
}

/** One wait for a run that holds its thread through storage. The run can end, park, or lose the thread to another. */
class RemoteRunWait {
  #outcome: 'ended' | 'suspended' = 'ended';
  #settled = false;
  #settle!: () => void;
  #timer?: ReturnType<typeof setTimeout>;
  #hasParked = false;
  #checking = false;
  #checkAgain = false;

  constructor(
    private readonly options: DurableThreadHoldOptions,
    private readonly target: RemoteRunWaitTarget,
  ) {}

  async finish(): Promise<'ended' | 'suspended'> {
    const { runtime, thread } = this.options;
    const { runId, untilSuspended, refused, abortSignal } = this.target;
    const topic = agentThreadStreamTopicForKey(thread.key);
    const finished = new Promise<void>(resolve => (this.#settle = resolve));
    const giveUp = () => this.#end('ended');

    abortSignal?.addEventListener('abort', giveUp, { once: true });
    if (abortSignal?.aborted) giveUp();

    try {
      // After a refusal the store knows more than old events, and an old end of this run would end the wait early.
      // Without events, the recheck still ends the wait.
      await thread.pubsub
        .subscribe(topic, this.#onEvent, refused ? { startFrom: 'latest' } : undefined)
        .catch(() => {});

      // The run may have left or parked before the subscription was open.
      const hasLeft = refused !== undefined && (await this.#hasLeft(refused.holderIsLive));
      if (hasLeft) this.#end('ended');
      if (untilSuspended && runtime.isRunSuspended(thread, runId)) this.#end('suspended');

      this.#scheduleRecheck();
      await finished;
    } finally {
      clearTimeout(this.#timer);
      abortSignal?.removeEventListener('abort', giveUp);
      await thread.pubsub.unsubscribe(topic, this.#onEvent).catch(() => {});
    }

    return this.#outcome;
  }

  readonly #onEvent: EventCallback = async (event, ack) => {
    // Every event is acked, or it stays pending on the backend. A failed ack must not hold up the wait.
    try {
      await ack?.();
    } catch {}

    const data = event.data as { type: string; runId?: string; streamId?: string } | undefined;
    const isOwn = data?.runId === this.target.runId;

    switch (data?.type) {
      case 'run-completed':
      case 'run-aborted':
      case 'run-failed':
      case 'run-discarded':
        if (isOwn) this.#leave(data.streamId);
        // The end of another run means that one had taken the thread over.
        else void this.#check();
        return;

      case 'run-registered':
        void this.#check();
        return;

      case 'run-suspended':
        if (!isOwn) return;
        if (this.target.untilSuspended) return this.#end('suspended');
        // Announced with the prompt and again once the claim is released, so the claim may still be live now.
        this.#hasParked = true;
        void this.#check();
    }
  };

  /** One read answers all events heard so far. Events heard during the read get one more. */
  async #check(): Promise<void> {
    this.#checkAgain = true;
    if (this.#checking) return;

    this.#checking = true;
    while (this.#checkAgain && !this.#settled) {
      this.#checkAgain = false;
      const hasLeft = await this.#hasLeft(this.#hasParked);
      if (hasLeft) this.#leave();
    }
    this.#checking = false;
  }

  #scheduleRecheck(): void {
    if (this.#settled) return;
    this.#timer = setTimeout(() => void this.#recheck(), AGENT_LEASE_TTL_MS);
  }

  async #recheck(): Promise<void> {
    // The claim goes first and alone: its read has a deadline, the store's has none.
    const claimIsGone = await this.#claimIsGone();
    const hasLeft = claimIsGone || (await this.#threadMovedOn());

    if (hasLeft) this.#leave();
    this.#scheduleRecheck();
  }

  async #hasLeft(readsClaim: boolean): Promise<boolean> {
    const [movedOn, claimIsGone] = await Promise.all([this.#threadMovedOn(), readsClaim ? this.#claimIsGone() : false]);
    return movedOn || claimIsGone;
  }

  async #threadMovedOn(): Promise<boolean> {
    const { store, runId, refused } = this.target;
    if (!store) return false;

    const holder = await store.getSignalRun({ threadId: this.options.thread.threadId }).catch(() => runId);
    if (holder === runId) return false;

    // A free thread proves nothing about a run the store never named.
    return holder !== null || refused !== undefined;
  }

  /** A claim that can't be read says nothing. */
  async #claimIsGone(): Promise<boolean> {
    const { runtime, agent } = this.options;
    const claim = await runtime.readRunClaimInTime({ agent, runId: this.target.runId });
    return claim === 'released' || claim === 'unfenced';
  }

  #leave(streamId?: string): void {
    if (this.#settled) return;
    this.options.runtime.forgetRemoteRun(this.options.thread, this.target.runId, streamId);
    this.#end('ended');
  }

  #end(outcome: 'ended' | 'suspended'): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#outcome = outcome;
    clearTimeout(this.#timer);
    this.#settle();
  }
}
