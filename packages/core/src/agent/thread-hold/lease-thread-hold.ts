import type { AnnouncedRun, ThreadHold, ThreadHoldOptions } from './thread-hold';

/**
 * Legacy: a run holds its thread with a lease in PubSub. Only for Inngest agents, calls without a `resourceId`, and
 * stores that can't hold threads. Build new features on `StoredThreadHold`.
 */
export class LeaseThreadHold implements ThreadHold {
  readonly usesLease = true;

  constructor(private readonly options: Pick<ThreadHoldOptions, 'runtime' | 'thread' | 'agent'>) {}

  activeRun() {
    return this.runToStop();
  }

  runAhead() {
    return this.runToStop();
  }

  liveRun() {
    return this.runToStop();
  }

  runToStop() {
    const { runtime, thread } = this.options;
    return runtime.getThreadLeaseOwnerRunId(thread.pubsub, thread);
  }

  async storedRun() {
    return undefined;
  }

  async parkedRun() {
    return undefined;
  }

  holdsThread(run: AnnouncedRun): Promise<boolean> {
    const { runtime, thread, agent } = this.options;
    const { runId } = run;
    const hasLease = runtime.hasLiveThreadLease(thread.pubsub, thread.key, runId);

    // Another agent's run can hold the thread through storage. Its claim then says whether it runs.
    const mayUseStorage = run.hasClaim && run.storesSignals;
    if (!mayUseStorage) return hasLease;

    return hasLease.then(async holds => holds || (await runtime.readRunClaimInTime({ agent, runId })) === 'live');
  }

  sendToHolder() {
    return undefined;
  }

  waitForRun(runId: string, untilSuspended?: boolean) {
    const { runtime, thread } = this.options;
    return runtime.waitForRemoteRunToFinish(thread.pubsub, thread.key, runId, untilSuspended);
  }

  reserve(runId: string, fromRunId?: string, fromOwner?: string) {
    const { runtime, thread } = this.options;
    return runtime.acquireOrTransferThreadLease(thread.pubsub, thread.key, runId, fromRunId, fromOwner);
  }

  // A run takes its lease when it registers.
  async entryFor() {
    return undefined;
  }

  giveBack(runId: string, owner?: string) {
    this.options.runtime.giveBackLease(this.options.thread, runId, owner);
  }
}
