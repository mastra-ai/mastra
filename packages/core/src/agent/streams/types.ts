import type { MastraServerCache } from '../../cache/base';
import type { PubSub } from '../../events/pubsub';
import type { ShouldPersistSnapshotFn } from '../../workflows/types';

/**
 * Event types emitted via pubsub for agent streaming
 */
export type AgentStreamEventType =
  | 'chunk'
  | 'iteration-start'
  | 'step-start'
  | 'step-finish'
  | 'finish'
  | 'error'
  | 'suspended'
  | 'abort'
  | 'iteration-complete'
  | 'ownership-claimed';

/**
 * Event emitted via pubsub for agent streaming
 */
export interface AgentStreamEvent<T = unknown> {
  /** Event type */
  type: AgentStreamEventType;
  /** Run identifier */
  runId: string;
  /** Event payload */
  data: T;
  /** Epoch ms at which a `chunk` event's chunk was produced. */
  producedAt?: number;
  /** Claim generation of the execution that published the event. See {@link Event.generation}. */
  generation?: number;
  /** Persisted model iteration for an iteration-start or step-start event. */
  stepIndex?: number;
  /**
   * Position of this event in its run topic's log. Only present on events read
   * back from the topic; it is stripped before an event reaches an `observe()`
   * consumer.
   */
  index?: number;
  /**
   * The `chunk` or `step-start` event's chunk already ran through the run's output processors
   * before it was published, so the stream consumer must not run them again.
   */
  outputProcessed?: boolean;
  /**
   * The producer built structured output from this `text-delta` chunk and publishes the object
   * itself, so the stream consumer must not accumulate the text into an object again.
   */
  structuredOutputBuilt?: boolean;
  /**
   * Set on an `object-result` chunk the producer built. `value` is the parsed answer before schema
   * validation, absent when the text did not parse. A consumer that holds the live schema validates
   * `value` itself, so Zod transforms run once, in the consumer, on a value that crossed the pubsub
   * as JSON. `nullToUndefined` says whether the nulls of the answer's optional fields validate as
   * undefined, because the model that answered it sends `null` for the fields it omits. Earlier
   * versions logged answers without it; readers use the run's saved flag for those.
   */
  objectResultRaw?: { value?: unknown; nullToUndefined?: boolean };
  /**
   * Set on each `step-start` event of a structured-output run: whether the step's model sends `null`
   * for the optional fields it omits, so a consumer that builds the step's structured output validates
   * those nulls as undefined. Earlier versions logged steps without it; readers use the run's saved flag for those.
   */
  structuredOutputNullToUndefined?: boolean;
  /**
   * Set on an `error` chunk that reports a structured-output validation or truncation failure, so
   * the consumer treats it as the plain engine treats its own: it drops the step's pending tool calls.
   */
  structuredOutputError?: boolean;
  /**
   * Set on a chunk its producer could not make final, which the plain engine would drop: a background task's result
   * published after the run parked or ended. A produced thread stream does not take it; run-stream readers still do.
   * @internal
   */
  notForThread?: boolean;
}

/**
 * Configuration of an agent's resumable run streams: the transport run events
 * are published on and the replay cache that lets readers reconnect.
 */
export interface AgentStreamsConfig {
  /** Select the default (in-process) or evented durable engine, or false for the plain Agent loop. */
  executionEngine?: 'default' | 'evented' | false;

  /** Maximum steps for the durable loop when neither defaultOptions nor the call sets a limit. */
  maxSteps?: number;

  /**
   * Storage version for new durable runs. Version 2 uses the run journal when supported,
   * otherwise new runs are stored as version 1. The agent logs a warning only when
   * `storageVersion: 2` is set on the agent or on Mastra. Existing runs keep their stored version.
   * The version comes from the agent's `storageVersion`, then Mastra's `durable.storageVersion`, then the
   * engine's default: 2 for the evented engine and 1 for the default engine.
   * @default Mastra's `durable.storageVersion`, else 2 with executionEngine 'evented' and 1 otherwise
   * @experimental
   */
  storageVersion?: 1 | 2;

  /** Snapshot persistence policy for durable execution. */
  shouldPersistSnapshot?: ShouldPersistSnapshotFn;

  /**
   * PubSub instance for streaming events.
   * Optional - if not provided, defaults to EventEmitterPubSub.
   */
  pubsub?: PubSub;

  /**
   * Cache instance for storing stream events.
   * Enables resumable streams - clients can disconnect and reconnect
   * without missing events.
   *
   * - If not provided: Inherits from Mastra instance, or uses InMemoryServerCache
   * - If provided: Uses the provided cache backend (e.g., Redis)
   * - If set to `false`: Disables caching (streams are not resumable)
   */
  cache?: MastraServerCache | false;

  /**
   * Per-topic opt-out of the replay cache.
   *
   * Return `false` to publish a topic straight through to the underlying
   * PubSub without recording it in the cache. Subscribers of that topic then
   * receive live events only and cannot resume from an offset. Use this to
   * trade replay for minimum publish latency on hot topics when the cache is
   * remote (e.g. cross-region Redis). Run-local topics are always excluded,
   * regardless of this option.
   */
  shouldCache?: (topic: string) => boolean;

  /**
   * Timeout in milliseconds before automatic cleanup of registry entries
   * after a stream finishes or errors. This provides a grace period for
   * late observers to access the stream.
   *
   * Defaults to 30000 (30 seconds).
   * Set to 0 to disable auto-cleanup (manual cleanup() required).
   */
  cleanupTimeoutMs?: number;
}
