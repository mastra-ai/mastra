import { reachesOtherProcesses } from '../../../events/reach';
import type { WorkflowRunStatus } from '../../../workflows/types';
import { AGENT_LEASE_RENEW_INTERVAL_MS } from '../../run-ownership';
import type { ThreadSignalsStore } from '../../stored-signals';
import { resumesWithNextMessage } from '../../suspended-run-snapshot';
import type {
  AnnouncedRun,
  HolderAnswer,
  PickedThreadHold,
  ThreadEntry,
  ThreadHold,
  ThreadHoldOptions,
  ThreadMessage,
} from '../../thread-hold/thread-hold';
import { AgentThreadLeaseConflictError } from '../../thread-stream-runtime';
import { isRunRegisteredOnBus } from '../run-registry';
import { RemoteRunWait } from './remote-run-wait';
import { agentUsesStorage } from './thread-store-lookup';
import type { AdmissionAnswer, SignalRunAdmissionStore } from './thread-store-lookup';
import { ThreadTurn } from './thread-turn';
import type { EnteringRun, ThreadTurnMode } from './thread-turn';

export interface StoredThreadHoldOptions extends ThreadHoldOptions {
  store: SignalRunAdmissionStore;
  recoversCrashedHolders: boolean;
}

/** The class below when `findStore` finds a store, else `fallback`. */
export function pickStoredHold(
  options: Omit<StoredThreadHoldOptions, 'store'>,
  findStore: () => AdmissionAnswer,
  fallback: () => PickedThreadHold,
): PickedThreadHold {
  const holdFor = (store: SignalRunAdmissionStore | undefined) =>
    store ? new StoredThreadHold({ ...options, store }) : fallback();

  const answer = options.thread.resourceId ? findStore() : undefined;
  return answer instanceof Promise ? answer.then(holdFor) : holdFor(answer);
}

/** A run holds its thread through the thread's row in memory storage. */
export class StoredThreadHold implements ThreadHold {
  readonly usesLease = false;

  constructor(private readonly options: StoredThreadHoldOptions) {}

  get signalsStore(): ThreadSignalsStore | undefined {
    const { store, thread } = this.options;
    const { threadId, resourceId } = thread;
    return resourceId ? { store, threadId, resourceId } : undefined;
  }

  async activeRun(): Promise<string | undefined> {
    const holder = await this.options.runtime.withinGrace(this.#readHolder(), AGENT_LEASE_RENEW_INTERVAL_MS, undefined);
    return holder?.runId;
  }

  async #readHolder(): Promise<{ runId: string; status: WorkflowRunStatus } | undefined> {
    const { runtime, thread, agent, store } = this.options;

    // A failed read counts as a free thread: a new run asks again before it takes the thread.
    const runId = await store.getSignalRun({ threadId: thread.threadId }).catch(() => null);
    if (!runId) return undefined;

    const claim = await runtime.readRunClaimInTime({ agent, runId });
    if (claim === 'live') return { runId, status: 'running' };

    // Read after the claim: a run saves that it parked before it releases its claim.
    const status = await runtime.readStoredRunStatus(agent, runId);
    return status === 'suspended' || status === 'waiting' ? { runId, status } : undefined;
  }

  async storedRun(): Promise<string | undefined> {
    const { store, thread } = this.options;
    const { threadId, resourceId } = thread;
    const [stored, runId] = await Promise.all([store.getThreadById({ threadId }), store.getSignalRun({ threadId })]);
    return stored?.resourceId === resourceId && runId ? runId : undefined;
  }

  async parkedRun(): Promise<string | undefined> {
    const [runId, holder] = await Promise.all([this.storedRun(), this.#readHolder()]);
    return holder?.runId === runId && holder?.status === 'suspended' ? runId : undefined;
  }

  async runToStop(): Promise<string | undefined> {
    const { runtime, thread } = this.options;
    const { pubsub } = thread;
    const runId = await this.storedRun();
    if (!runId) return undefined;

    // An in-process bus reaches the run only when the run is on that bus too. A run on the lease can still be.
    const isReachable = reachesOtherProcesses(pubsub) || isRunRegisteredOnBus(runId, pubsub);
    return isReachable ? runId : runtime.getThreadLeaseOwnerRunId(pubsub, thread);
  }

  async liveRun(): Promise<string | undefined> {
    const { runtime, thread, agent, store } = this.options;
    const runId = await store.getSignalRun({ threadId: thread.threadId });
    if (!runId) return undefined;

    const claim = await runtime.readRunClaimInTime({ agent, runId });
    if (claim === 'unknown') throw new Error(`Could not read whether run ${runId} is still live`);
    return claim === 'live' ? runId : undefined;
  }

  async holdsThread(run: AnnouncedRun): Promise<boolean> {
    const { runtime, agent, memory, thread, store } = this.options;
    const { runId } = run;

    if (!run.hasClaim) {
      // Agents that use storage announce a run without a claim only to show a saved signal.
      const onlyShowsSignal = await agentUsesStorage(run.agentId, agent, memory);
      return onlyShowsSignal ? false : runtime.hasLiveThreadLease(thread.pubsub, thread.key, runId);
    }

    // Read before the claim: past turns that are heard again stop here, so their claims are never read.
    const read = store.getSignalRun({ threadId: thread.threadId }).catch(() => null);
    const holder = await runtime.withinGrace(read, AGENT_LEASE_RENEW_INTERVAL_MS, null);
    if (holder !== runId) return false;

    const claim = await runtime.readRunClaimInTime({ agent, runId });
    return claim === 'live';
  }

  async sendToHolder(message: ThreadMessage): Promise<HolderAnswer | undefined> {
    const { runtime, thread, agent, store } = this.options;
    const { signal, scopes, onlyRunId, ifActive } = message;
    const holderRunId = message.holderRunId ?? (await this.runAhead());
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

    const stored = await runtime.storeSignalForRun(thread, agent, store, { runId: holderRunId, signal });
    if (stored) return { holderRunId, accepted: { action: 'deliver', runId: holderRunId } };

    // A caller that was told the holder has no turn of its own to start.
    if (!message.holderRunId) return undefined;
    return { holderRunId, accepted: { action: 'blocked', reason: 'thread-blocked', runId: holderRunId } };
  }

  /** A run parked until the next message is not one: a new turn answers it, and its process may be gone. */
  async runAhead(): Promise<string | undefined> {
    const holder = await this.#readHolder();
    if (holder?.status !== 'suspended') return holder?.runId;

    // A failed read starts a new turn.
    const parkedUntilMessage = await resumesWithNextMessage(this.options.agent, holder.runId).catch(() => true);
    return parkedUntilMessage ? undefined : holder.runId;
  }

  waitForRun(runId: string, untilSuspended = false): Promise<'ended' | 'suspended'> {
    return new RemoteRunWait(this.options, { runId, store: this.options.store, untilSuspended }).finish();
  }

  async leavesSilently(runId: string): Promise<boolean> {
    const { store, agent } = this.options;
    const abortSignal = agent.getMastraInstance?.()?.__shutdownSignal;
    let liveRunId: string | undefined = runId;
    let refused = { holderIsLive: true };
    const readLiveRun = async () => {
      try {
        const answer = await this.liveRun();
        refused = { holderIsLive: true };
        return answer;
      } catch {
        // Then the next wait doesn't begin with a look at the claim, which could end it at once, again and again.
        refused = { holderIsLive: false };
        return liveRunId;
      }
    };
    while ((liveRunId = await readLiveRun())) {
      const target = { runId: liveRunId, store, refused, abortSignal, inBackground: true };
      const wait = new RemoteRunWait(this.options, target);
      await wait.finish();
      if (abortSignal?.aborted || wait.endStatus) return false;
    }
    const parkedRunId = await this.parkedRun();
    // As in `runAhead()`: a failed read starts a new turn.
    return !parkedRunId || resumesWithNextMessage(agent, parkedRunId).catch(() => true);
  }

  async reserve(runId: string, fromRunId?: string) {
    if (fromRunId) this.options.runtime.leaveStoredThread(this.options.thread, fromRunId);
    return { acquired: true, owner: runId };
  }

  async entryFor(run: EnteringRun, mode: ThreadTurnMode): Promise<ThreadEntry | undefined> {
    const { runtime, thread, agent, store, recoversCrashedHolders } = this.options;
    const { threadId, resourceId } = thread;
    const { runId, runFence: fence } = run.executionFence;
    // Without a fence nothing could stop this run's late writes, so it takes the lease.
    if (!fence || !resourceId) return undefined;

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
      recoversCrashedHolders,
      // A failed read counts as an approval, which must not be displaced.
      waitsForNextMessage: holderRunId => resumesWithNextMessage(agent, holderRunId).catch(() => false),
      waitForHolder: (holderRunId, holderIsLive) => {
        // A server that stops hears of nothing any more, not even of the holder's end.
        const signals = [run.abortSignal, mastra?.__shutdownSignal].filter(signal => signal !== undefined);
        const abortSignal = AbortSignal.any(signals);
        const target = { runId: holderRunId, store, refused: { holderIsLive }, abortSignal };
        const wait = new RemoteRunWait(this.options, target);
        return runtime.whileAwaiting(
          thread,
          runId,
          holderRunId,
          wait.finish().then(() => wait.endStatus),
        );
      },
    });

    return {
      hold: this,
      enter: () => runtime.whileEntering(thread.pubsub, runId, () => turn.take(), this),
      leave: async () => {
        if (!turn.holdsThread) return;
        // Nothing was consumed, so a stored message this run took waits again.
        await store.closeSignalRun({ threadId, runId, consumedIds: [], fence });
        await runtime.announceUnstartedRun(thread, runId);
      },
      wakeWaitingTurns: () => runtime.announceUnstartedRun(thread, runId),
    };
  }

  giveBack(runId: string): void {
    this.options.runtime.leaveStoredThread(this.options.thread, runId);
  }
}
