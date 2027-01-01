import { RemoteRunWait } from '../durable/thread-hold/remote-run-wait';
import type { AnnouncedRun, ThreadHold, ThreadHoldOptions } from './thread-hold';

/**
 * For plain agents whose storage can't hold threads. The runtime knows which run of this process has the thread, and
 * nothing coordinates it with other servers.
 */
export class InMemoryThreadHold implements ThreadHold {
  readonly usesLease = false;

  constructor(private readonly options: ThreadHoldOptions) {}

  async activeRun() {
    const { runtime, thread } = this.options;
    return runtime.getActiveThreadRunId(thread, thread.pubsub);
  }

  runAhead() {
    return this.activeRun();
  }

  liveRun() {
    return this.activeRun();
  }

  runToStop() {
    return this.activeRun();
  }

  async storedRun() {
    return undefined;
  }

  async parkedRun() {
    return undefined;
  }

  async holdsThread({ runId, hasClaim, storesSignals }: AnnouncedRun) {
    // Another agent's run can hold the thread through storage. Its claim then says whether it runs.
    const mayUseStorage = hasClaim && storesSignals;
    if (!mayUseStorage) return (await this.activeRun()) === runId;

    const { runtime, agent } = this.options;
    return (await runtime.readRunClaimInTime({ agent, runId })) === 'live';
  }

  sendToHolder() {
    return undefined;
  }

  waitForRun(runId: string, untilSuspended?: boolean) {
    return new RemoteRunWait(this.options, { runId, store: undefined, untilSuspended }).finish();
  }

  async reserve(runId: string, fromRunId?: string) {
    if (fromRunId) this.giveBack(fromRunId);
    return { acquired: true, owner: runId };
  }

  async entryFor() {
    return undefined;
  }

  giveBack(runId: string): void {
    // The run before this one can have been on the lease.
    this.options.runtime.leaveStoredThread(this.options.thread, runId);
  }
}
