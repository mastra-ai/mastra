import type { EventCallback } from '../../../events/types';
import { AGENT_LEASE_RENEW_INTERVAL_MS, AGENT_LEASE_TTL_MS } from '../../run-ownership';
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
  /** Nobody waits for the outcome, so the process may exit meanwhile. */
  inBackground?: boolean;
}

/**
 * One wait for a run that holds its thread through storage. The run can end, park, or lose the thread to another.
 * Events only make it faster: without them, it still looks at the thread when the run's claim ends, and at least every
 * `AGENT_LEASE_TTL_MS`.
 */
export class RemoteRunWait {
  #outcome: 'ended' | 'suspended' = 'ended';
  #settled = false;
  #settle!: () => void;
  #timer?: ReturnType<typeof setTimeout>;
  #nextLookAt = Infinity;
  #hasParked = false;
  #checking = false;
  #checkAgain = false;
  /** The final status the run announced. `undefined` when its end was not heard. */
  endStatus: string | undefined;

  constructor(
    private readonly options: ThreadHoldOptions,
    private readonly target: RemoteRunWaitTarget,
  ) {}

  async finish(): Promise<'ended' | 'suspended'> {
    const { pubsub, key } = this.options.thread;
    const { refused, abortSignal } = this.target;
    const topic = agentThreadStreamTopicForKey(key);
    const finished = new Promise<void>(resolve => (this.#settle = resolve));
    const giveUp = () => this.#end('ended');

    abortSignal?.addEventListener('abort', giveUp, { once: true });
    if (abortSignal?.aborted) giveUp();

    // Not awaited: while a broker is down, subscribing and unsubscribing can stay pending instead of failing.
    this.#scheduleRecheck();
    // After a refusal the store knows more than old events, and an old end of this run would end the wait early.
    const startFrom = refused && ({ startFrom: 'latest' } as const);
    const subscribed = pubsub.subscribe(topic, this.#onEvent, startFrom).catch(() => {});
    void subscribed.then(() => this.#firstLook());

    await finished;
    abortSignal?.removeEventListener('abort', giveUp);
    // Also closes a subscription that opens only now.
    void subscribed.then(() => pubsub.unsubscribe(topic, this.#onEvent)).catch(() => {});

    return this.#outcome;
  }

  /** The run may have left or parked before the subscription was open. */
  async #firstLook(): Promise<void> {
    const { runtime, thread } = this.options;
    const { runId, untilSuspended, refused } = this.target;
    if (this.#settled) return;

    const hasLeft = refused !== undefined && (await this.#hasLeft(refused.holderIsLive));
    if (hasLeft) this.#end('ended');
    if (untilSuspended && runtime.isRunSuspended(thread, runId)) this.#end('suspended');
  }

  readonly #onEvent: EventCallback = async (event, ack) => {
    // Every event is acked, or it stays pending on the backend. A failed ack must not hold up the wait.
    try {
      await ack?.();
    } catch {}

    const data = event.data as { type: string; runId?: string; streamId?: string; status?: string } | undefined;
    const isOwn = data?.runId === this.target.runId;

    switch (data?.type) {
      case 'run-completed':
      case 'run-aborted':
      case 'run-failed':
      case 'run-discarded':
        if (isOwn) {
          this.endStatus = finalStatus(data);
          this.#leave(data.streamId);
        }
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

  /** Keeps an earlier look. A wrong clock of the store only moves the look: the store decides who is alive. */
  #scheduleRecheck(inMs = AGENT_LEASE_TTL_MS): void {
    const delay = Math.min(Math.max(inMs, AGENT_LEASE_RENEW_INTERVAL_MS), AGENT_LEASE_TTL_MS);
    const lookAt = Date.now() + delay;
    if (this.#settled || lookAt >= this.#nextLookAt) return;

    this.#nextLookAt = lookAt;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#recheck(), delay);
    if (this.target.inBackground) this.#timer.unref?.();
  }

  async #recheck(): Promise<void> {
    // Before the reads, so that slow ones don't delay it.
    this.#nextLookAt = Infinity;
    this.#scheduleRecheck();
    const hasLeft = await this.#hasLeft(true);
    if (hasLeft) this.#leave();
  }

  async #hasLeft(readsClaim: boolean): Promise<boolean> {
    const [movedOn, claimIsGone] = await Promise.all([this.#threadMovedOn(), readsClaim ? this.#claimIsGone() : false]);
    return movedOn || claimIsGone;
  }

  async #threadMovedOn(): Promise<boolean> {
    const { runtime, thread } = this.options;
    const { store, runId, refused } = this.target;
    if (!store) return false;

    // No answer in time counts as no change, like a failed read.
    const read = store.getSignalRun({ threadId: thread.threadId }).catch(() => runId);
    const holder = await runtime.withinGrace(read, AGENT_LEASE_RENEW_INTERVAL_MS, runId);
    if (holder === runId) return false;

    // A free thread proves nothing about a run the store never named.
    return holder !== null || refused !== undefined;
  }

  /** A claim that can't be read says nothing. */
  async #claimIsGone(): Promise<boolean> {
    const { runtime, agent } = this.options;
    const claim = await runtime.readRunClaimInTime({ agent, runId: this.target.runId }, leaseExpiresAt =>
      this.#scheduleRecheck(leaseExpiresAt.getTime() - Date.now()),
    );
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

function finalStatus({ type, status }: { type: string; status?: string }): string | undefined {
  if (type === 'run-failed') return 'failed';
  if (type === 'run-aborted') return 'canceled';
  // A server that shuts down hands its run back, and another one can continue it.
  return status === 'interrupted' ? undefined : status;
}
