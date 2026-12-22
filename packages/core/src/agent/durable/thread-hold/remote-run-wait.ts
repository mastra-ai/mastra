import type { EventCallback } from '../../../events/types';
import { AGENT_LEASE_TTL_MS } from '../../run-ownership';
import type { ThreadHoldOptions } from '../../thread-hold/thread-hold';
import { agentThreadStreamTopicForKey } from '../../thread-stream-topic';
import type { SignalRunAdmissionStore } from './thread-store-lookup';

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
export class RemoteRunWait {
  #outcome: 'ended' | 'suspended' = 'ended';
  #settled = false;
  #settle!: () => void;
  #timer?: ReturnType<typeof setTimeout>;
  #hasParked = false;
  #checking = false;
  #checkAgain = false;

  constructor(
    private readonly options: ThreadHoldOptions,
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
