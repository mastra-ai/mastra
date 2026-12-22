import { createDeliveryOwnership, runInDelivery } from '../../events/delivery-ownership';
import type { Event } from '../../events/types';
import type { Mastra } from '../../mastra';
import { WorkflowEventProcessor } from '../../workflows/evented/workflow-event-processor';
import { HttpRemoteStrategy } from '../strategies/http-remote-strategy';
import { PullTransport } from '../transport/pull-transport';
import type { WorkerTransport } from '../transport/transport';
import type { StepExecutionStrategy } from '../types';
import { MastraWorker } from '../worker';
import type { WorkerDeps, WorkerStopOptions } from '../worker';

export const ORCHESTRATION_GROUP = 'mastra-orchestration';
const DEFAULT_LEASE_RENEW_INTERVAL_MS = 10_000;

export interface OrchestrationWorkerConfig {
  group?: string;
  /**
   * How often (in ms) to renew an in-flight event's delivery lease while it is
   * being handled, for PubSub backends that support it. Defaults to 10000.
   */
  leaseRenewIntervalMs?: number;
  /**
   * Picks the Mastra instance that handles an event, for a worker that serves
   * many instances from one stream (e.g. one per tenant). `release` runs once the
   * event is handled. Returning `undefined` drops the event: no instance can run it.
   * A rejection redelivers it. Without this, every event runs on the worker's own Mastra.
   */
  resolveMastra?: (event: Event) => Promise<ResolvedMastra | undefined>;
  /**
   * For terminal events handled by this worker's processor, awaited before publishing
   * the terminal result or deleting the snapshot. Must be idempotent.
   * A rejection withholds finish publication and asks the transport to redeliver.
   * Callback and finish publication failures, and failures after the finish was published,
   * retry without the delivery attempt cap; other failures handling the terminal event keep
   * the normal delivery budget, counted per process and reset when the process restarts.
   * Only Redis Streams and Valkey Streams bypass their transport delivery cap;
   * local-only deliveries retry in memory and do not survive process restart.
   * Delegated events are handled by the run owner's processor, not this worker's.
   * To observe delegated runs, all processors that can own those runs
   * must configure it; the in-process Mastra handler does not invoke it.
   */
  onWorkflowTerminal?: (event: Pick<Event, 'type' | 'runId' | 'data'>) => Promise<void>;
}

interface ResolvedProcessor {
  processor: WorkflowEventProcessor;
  mastra?: Mastra;
  release?: ResolvedMastra['release'];
}

export interface ResolvedMastra {
  mastra: Mastra;
  release?: () => void | Promise<void>;
}

/**
 * Processes workflow events (step.run, step.end, start, cancel, etc.)
 * by delegating to the WorkflowEventProcessor.
 *
 * Subscribes to the PubSub "workflows" topic and routes events to WEP.
 *
 * When MASTRA_STEP_EXECUTION_URL is set, injects HttpRemoteStrategy into
 * WEP so step execution happens over HTTP to the server. Otherwise WEP
 * executes steps directly in-process.
 */
export class OrchestrationWorker extends MastraWorker {
  readonly name = 'orchestration';

  #config: OrchestrationWorkerConfig;
  #transport?: WorkerTransport;
  #processor?: WorkflowEventProcessor;
  // A processor holds per-run state (abort controllers, delivery budgets), so each
  // resolved instance keeps one across events.
  #processors = new WeakMap<Mastra, WorkflowEventProcessor>();
  #strategy?: StepExecutionStrategy;
  #running = false;
  #starting?: Promise<void>;
  #releaseConsumer?: () => void;

  constructor(config: OrchestrationWorkerConfig = {}) {
    super();
    const interval = config.leaseRenewIntervalMs;
    if (interval !== undefined && (!Number.isFinite(interval) || interval <= 0)) {
      throw new Error(`OrchestrationWorker: leaseRenewIntervalMs must be a positive number, got ${interval}`);
    }
    this.#config = config;
  }

  async init(deps: WorkerDeps): Promise<void> {
    await super.init(deps);

    if (!deps.mastra && !this.#config.resolveMastra) {
      throw new Error('OrchestrationWorker requires Mastra instance or resolveMastra');
    }

    // OrchestrationWorker drives a pull subscription on the workflow topic.
    // Push-only pubsubs (EventEmitter, GCP push subscriptions) deliver events
    // through different paths and must not be paired with this worker.
    const modes = deps.pubsub.supportedModes ?? ['pull'];
    if (!modes.includes('pull')) {
      throw new Error(
        `OrchestrationWorker requires a pull-capable PubSub, but the configured pubsub only supports: ${modes.join(', ')}. ` +
          `Either remove OrchestrationWorker from the workers list or use a pull-capable PubSub (e.g. Redis Streams).`,
      );
    }

    // If MASTRA_STEP_EXECUTION_URL is set, use HttpRemoteStrategy
    // (standalone worker calling back to the server for step execution).
    // The strategy reads MASTRA_WORKER_AUTH_TOKEN itself and forwards it
    // through the server's normal Mastra auth provider — there is no
    // separate "worker secret" gate.
    const remoteUrl = process.env.MASTRA_STEP_EXECUTION_URL;
    if (remoteUrl) {
      this.#strategy = new HttpRemoteStrategy({
        serverUrl: remoteUrl,
      });
    }

    if (deps.mastra) this.#processor = this.#processorFor(deps.mastra);
  }

  #processorFor(mastra: Mastra): WorkflowEventProcessor {
    let processor = this.#processors.get(mastra);
    if (!processor) {
      processor = new WorkflowEventProcessor({
        mastra,
        stepExecutionStrategy: this.#strategy,
        onWorkflowTerminal: this.#config.onWorkflowTerminal,
      });
      this.#processors.set(mastra, processor);
    }
    return processor;
  }

  #localProcessor(): ResolvedProcessor {
    if (!this.#processor) throw new Error('OrchestrationWorker not initialized');
    return { processor: this.#processor, mastra: this.deps?.mastra };
  }

  async #resolveProcessor(
    event: Event,
    resolve: NonNullable<OrchestrationWorkerConfig['resolveMastra']>,
  ): Promise<ResolvedProcessor | undefined> {
    const resolved = await resolve(event);
    return (
      resolved && { processor: this.#processorFor(resolved.mastra), mastra: resolved.mastra, release: resolved.release }
    );
  }

  async start(): Promise<void> {
    if (this.#running) return;
    // Concurrent callers share one in-flight start so only one transport subscribes.
    this.#starting ??= this.#start().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  override whenStarted(): Promise<void> {
    return this.#starting ?? Promise.resolve();
  }

  async #start(): Promise<void> {
    if (!this.deps) throw new Error('OrchestrationWorker: call init() before start()');

    const group = this.#config.group ?? ORCHESTRATION_GROUP;
    const transport = new PullTransport({
      pubsub: this.deps.pubsub,
      group,
      logger: this.deps.logger,
      uncappedEventTypes: this.#config.onWorkflowTerminal ? ['workflow.end', 'workflow.fail'] : undefined,
    });

    await transport.start({
      route: (event, ack, nack, extend) => this.#processEvent(event, ack, nack, extend),
    });

    this.#transport = transport;
    this.#running = true;
    const processor = this.#processor;
    if (processor) {
      this.#releaseConsumer = this.deps.mastra?.__registerWorkflowEventConsumer(event => processor.handle(event));
    }
  }

  async stop(options?: WorkerStopOptions): Promise<void> {
    await this.#starting?.catch(() => {});
    if (!this.#running) return;

    this.#releaseConsumer?.();
    this.#releaseConsumer = undefined;
    // Only clear running state once the transport has actually unsubscribed;
    // a failed stop leaves the worker running so a retry can finish teardown.
    if (this.#transport) {
      await this.#transport.stop(options);
      this.#transport = undefined;
    }
    this.#running = false;
  }

  /** True once started, and while a start is in flight, so callers that gate stop() on it don't skip a starting worker. */
  get isRunning(): boolean {
    return this.#running || this.#starting !== undefined;
  }

  override get isStarted(): boolean {
    return this.#running;
  }

  async #processEvent(
    event: Event,
    ack?: () => Promise<void>,
    nack?: () => Promise<void>,
    extend?: () => Promise<boolean | void>,
  ): Promise<void> {
    const logger = this.deps?.logger;
    const fields = eventFields(event);
    if ((event.deliveryAttempt ?? 1) > 1) {
      logger?.warn('OrchestrationWorker: redelivered event', fields);
    } else {
      logger?.debug('OrchestrationWorker: received event', fields);
    }
    // Keep the delivery's lease alive from receipt until it is acked or nacked, so
    // the broker does not hand a slow resolution or a long-running step to another
    // consumer (#24589). Once it has anyway, work still running for this delivery
    // sees the loss and stops publishing what the new consumer now publishes.
    const ownership = extend ? createDeliveryOwnership(extend) : undefined;
    const heartbeat = ownership
      ? setInterval(() => {
          ownership.renew().catch(e => {
            logger?.error('OrchestrationWorker: error extending event lease', { error: e });
          });
        }, this.#config.leaseRenewIntervalMs ?? DEFAULT_LEASE_RENEW_INTERVAL_MS)
      : undefined;
    let resolved: ResolvedProcessor | undefined;
    try {
      const outcome = await runInDelivery(ownership, () => this.#runEvent(event, fields, r => (resolved = r)));
      await this.#settle(outcome, ack, nack);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      ownership?.settle();
      try {
        await resolved?.release?.();
      } catch (e) {
        logger?.error('OrchestrationWorker: error releasing resolved Mastra', { ...fields, error: e });
      }
    }
  }

  /** Resolves the instance, prepares it and handles the event. Never throws. */
  async #runEvent(
    event: Event,
    fields: ReturnType<typeof eventFields>,
    retain: (resolved: ResolvedProcessor) => void,
  ): Promise<{ ok: true } | { ok: false; retry: boolean }> {
    const logger = this.deps?.logger;
    const receivedAt = Date.now();
    let resolved: ResolvedProcessor | undefined;
    try {
      // Without a resolver nothing is awaited before the handler, so an in-process
      // delivery reaches the processor synchronously, as it always has.
      const resolve = this.#config.resolveMastra;
      resolved = resolve ? await this.#resolveProcessor(event, resolve) : this.#localProcessor();
    } catch (e) {
      logger?.error('OrchestrationWorker: error resolving Mastra for event', { ...fields, error: e });
      return { ok: false, retry: true };
    }
    if (!resolved) {
      logger?.warn('OrchestrationWorker: no Mastra resolved for event, dropping it', fields);
      return { ok: true };
    }
    // Retained before setup so the caller releases it whatever happens next.
    retain(resolved);
    const resolveMs = Date.now() - receivedAt;

    let result: { ok: true } | { ok: false; retry: boolean };
    try {
      // A resolved instance may have gained agents (and their durable loops) or
      // need the experiment workflow since it was built; the worker's own
      // instance is prepared by startWorkers().
      if (this.#config.resolveMastra) await resolved.mastra?.__prepareWorkflowEvent(event);
      // The local processor is used (rather than mastra.handleWorkflowEvent)
      // because it carries the standalone-worker step-execution strategy
      // (HttpRemoteStrategy when MASTRA_STEP_EXECUTION_URL is set), which the
      // shared in-process handler doesn't have. A sibling Mastra instance in
      // this process may be executing the run; it then processes the event.
      result = await (resolved.mastra?.__delegateWorkflowEvent(event) ?? resolved.processor.handle(event));
    } catch (e) {
      // A throw is unexpected (handle reports failures as results), so redeliver rather than lose the step.
      logger?.error('OrchestrationWorker: event handler threw', { ...fields, error: e });
      result = { ok: false, retry: true };
    }
    const handled = { ...fields, resolveMs, durationMs: Date.now() - receivedAt };
    if (result.ok) {
      logger?.debug('OrchestrationWorker: handled event', handled);
    } else {
      logger?.error('OrchestrationWorker: error processing event', { ...handled, retry: result.retry });
    }
    return result;
  }

  /**
   * Acks on success. Only asks the transport to redeliver on retryable failures;
   * on terminal failures (e.g. WorkflowEventProcessor exhausted its delivery
   * budget and already published workflow.fail) it acks so the poisoned event
   * drops out of the queue instead of looping forever.
   */
  async #settle(
    result: { ok: true } | { ok: false; retry: boolean },
    ack?: () => Promise<void>,
    nack?: () => Promise<void>,
  ): Promise<void> {
    const settle = !result.ok && result.retry ? nack : ack;
    try {
      await settle?.();
    } catch (e) {
      this.deps?.logger?.error(`OrchestrationWorker: error ${settle === nack ? 'nacking' : 'acking'} event`, {
        error: e,
      });
    }
  }
}

/** What identifies one delivery of an event in the worker's logs. */
function eventFields(event: Event) {
  return {
    type: event.type,
    runId: event.runId,
    eventId: event.id,
    deliveryAttempt: event.deliveryAttempt,
    stepIndex: event.stepIndex,
  };
}
