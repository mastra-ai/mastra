import { reachesOtherProcesses } from '../../../events/reach';
import type { WorkflowRunStatus } from '../../../workflows/types';
import { AGENT_LEASE_RENEW_INTERVAL_MS } from '../../run-ownership';
import { mastraDBMessageToSignal } from '../../signals';
import type { CreatedAgentSignal } from '../../signals';
import { resumesWithNextMessage } from '../../suspended-run-snapshot';
import type {
  AnnouncedRun,
  HolderAnswer,
  ThreadEntry,
  ThreadHold,
  ThreadHoldOptions,
  ThreadMessage,
} from '../../thread-hold/thread-hold';
import {
  AgentThreadLeaseConflictError,
  SignalAlreadyAnsweredError,
  signalContentKey,
} from '../../thread-stream-runtime';
import { isRunRegisteredOnBus } from '../run-registry';
import { RemoteRunWait } from './remote-run-wait';
import { agentUsesStorage } from './thread-store-lookup';
import type { SignalRunAdmissionStore } from './thread-store-lookup';
import { ThreadTurn } from './thread-turn';
import type { EnteringRun, ThreadTurnMode } from './thread-turn';

export interface DurableThreadHoldOptions extends ThreadHoldOptions {
  store: SignalRunAdmissionStore;
  recoversCrashedHolders: boolean;
}

/** Durable agents hold a thread through its row in memory storage. */
export class DurableThreadHold implements ThreadHold {
  readonly usesLease = false;

  constructor(private readonly options: DurableThreadHoldOptions) {}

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

  async runToStop(): Promise<string | undefined> {
    const { runtime, thread, store } = this.options;
    const { pubsub, threadId, resourceId } = thread;
    const [stored, runId] = await Promise.all([store.getThreadById({ threadId }), store.getSignalRun({ threadId })]);
    if (stored?.resourceId !== resourceId || !runId) return undefined;

    // An in-process bus reaches the run only when the run is on that bus too. A run on the lease can still be.
    const isReachable = reachesOtherProcesses(pubsub) || isRunRegisteredOnBus(runId, pubsub);
    return isReachable ? runId : runtime.getThreadLeaseOwnerRunId(pubsub, thread);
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
    const { signal, queued, scopes, onlyRunId, ifActive } = message;
    const holderRunId = message.holderRunId ?? (await this.#runForNextMessage());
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
  async #runForNextMessage(): Promise<string | undefined> {
    const holder = await this.#readHolder();
    if (holder?.status !== 'suspended') return holder?.runId;

    // A failed read starts a new turn.
    const parkedUntilMessage = await resumesWithNextMessage(this.options.agent, holder.runId).catch(() => true);
    return parkedUntilMessage ? undefined : holder.runId;
  }

  waitForRun(runId: string, untilSuspended = false): Promise<'ended' | 'suspended'> {
    return new RemoteRunWait(this.options, { runId, store: this.options.store, untilSuspended }).finish();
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

        // A sender that gave up waiting may have sent the signal again, to the run that had the thread.
        const { wakeSignal } = run;
        if (!turn.waitedFor || !wakeSignal) return;
        if (await wasAnsweredMeanwhile(store, threadId, wakeSignal)) {
          throw new SignalAlreadyAnsweredError(runId, turn.waitedFor);
        }
      },
      leave: async () => {
        if (!hasEntered) return;
        // Nothing was consumed, so a stored message this run took waits again.
        await store.closeSignalRun({ threadId, runId, consumedIds: [], fence });
        await runtime.announceUnstartedRun(thread, runId);
      },
    };
  }

  giveBack(runId: string): void {
    this.options.runtime.leaveStoredThread(this.options.thread, runId);
  }
}

/** Whether another run took a later copy of `signal`. A copy that still waits in a queue was read by no run. */
async function wasAnsweredMeanwhile(
  store: SignalRunAdmissionStore,
  threadId: string,
  signal: CreatedAgentSignal,
): Promise<boolean> {
  const { messages } = await store.listMessagesById({ messageIds: [signal.id] });
  const saved = messages.find(message => message.threadId === threadId && message.role === 'signal');
  if (!saved || !signal.acceptedAt) return false;

  const copy = mastraDBMessageToSignal(saved);
  // An earlier copy belongs to a turn that ended before this send, which asks for a new one.
  const isLater = copy.acceptedAt !== undefined && copy.acceptedAt > signal.acceptedAt;
  return isLater && signalContentKey(copy) === signalContentKey(signal);
}
