/**
 * Top-level observability infrastructure types.
 *
 * This file contains the core observability interfaces for managing instances,
 * exporters, bridges, configuration, event bus, and the context mixin.
 *
 * For tracing-specific types (spans, span types, attributes, etc.), see tracing.ts.
 */
import type { IMastraLogger } from '../../logger';
import type { Mastra } from '../../mastra';
import type { RequestContext } from '../../request-context';
import type { ClientObservabilityProxy } from './client';
import type {
  FeedbackEvent,
  FeedbackInput,
  FeedbackReplacementEvent,
  FeedbackReplacementInput,
  FeedbackReviewStatusInput,
  FeedbackReviewStatusEvent,
} from './feedback';
import type { LoggerContext, LogEvent } from './logging';
import type { MetricsContext, MetricEvent } from './metrics';
import type { ScoreEvent, ScoreInput } from './scores';
import type {
  AnySpan,
  AnyExportedSpan,
  RecordedTrace,
  CreateSpanOptions,
  EntityType,
  ExportedSpan,
  Span,
  SpanIds,
  SpanSnapshot,
  SpanOutputProcessor,
  SpanType,
  StartSpanOptions,
  TracingContext,
  TracingEvent,
  SpanFilteredEvent,
} from './tracing';

// ============================================================================
// ObservabilityContext
// ============================================================================

/**
 * Canonical observability correlation and execution context.
 * These fields can travel alongside observability signals without being encoded in labels.
 */
export interface CorrelationContext {
  /**
   * @deprecated Use the signal's top-level `traceId` instead.
   */
  traceId?: string;
  /**
   * @deprecated Use the signal's top-level `spanId` instead.
   */
  spanId?: string;
  entityType?: EntityType;
  entityId?: string;
  entityName?: string;
  entityVersionId?: string;
  parentEntityType?: EntityType;
  parentEntityId?: string;
  parentEntityName?: string;
  parentEntityVersionId?: string;
  rootEntityType?: EntityType;
  rootEntityId?: string;
  rootEntityName?: string;
  rootEntityVersionId?: string;
  userId?: string;
  organizationId?: string;
  resourceId?: string;
  runId?: string;
  sessionId?: string;
  threadId?: string;
  requestId?: string;
  environment?: string;
  source?: string;
  serviceName?: string;
  experimentId?: string;
  tags?: string[];
}

/**
 * Mixin interface that provides unified observability access.
 * All execution contexts (tools, workflow steps, processors) extend this
 * to gain access to tracing, logging, and metrics.
 *
 * ## Naming conventions
 *
 * `tracingContext` is the **source** — it represents your position in the span tree.
 * Creating a child span produces a new `tracingContext` with that child as `currentSpan`.
 *
 * `loggerVNext` and `metrics` are **derived** — they are rebuilt from the current span so that
 * log entries and metric data points are automatically correlated to the active trace:
 *
 * ```
 * tracingContext → create child span → new tracingContext
 *                                    → new loggerVNext (correlated to child span)
 *                                    → new metrics     (tagged with child span metadata)
 * ```
 *
 * The short names (`tracing`, `loggerVNext`, `metrics`) read naturally at **usage sites**:
 * `tracing.createSpan()`, `loggerVNext.info()`, `metrics.record()`.
 *
 * `loggerVNext` uses the VNext suffix to distinguish from the existing `logger: IMastraLogger`
 * infrastructure logger used throughout the codebase (e.g. `MastraPrimitives.logger`).
 *
 * The `tracingContext` alias is preferred at **forwarding sites** where the "Context"
 * suffix clarifies that a structural context object is being passed, not a subsystem.
 */
export interface ObservabilityContext {
  /** Tracing context for span creation and tree navigation. */
  tracing: TracingContext;

  /** Logger derived from the current span — log entries are trace-correlated. Uses VNext suffix to avoid conflict with IMastraLogger. */
  loggerVNext: LoggerContext;

  /** Metrics derived from the current span — data points are span-tagged. */
  metrics: MetricsContext;

  /**
   * Alias for `tracing`. Preferred at forwarding sites where the "Context" suffix
   * clarifies that a structural context object is being passed between functions.
   */
  tracingContext: TracingContext;
}

// ============================================================================
// Shared Scorer Types
// ============================================================================

/** Where a registered definition came from. */
export type DefinitionSource = 'code' | 'stored' | 'fs';

/** What kind of scoring flow produced the score. */
export type ScorerScoreSource = 'live' | 'trace' | 'experiment';

/** How the scorer interpreted the target data. */
export type ScorerTargetScope = 'span' | 'trajectory';

/** Execution style for a scorer step. */
export type ScorerStepType = 'function' | 'prompt';

// ============================================================================
// ObservabilityEventBus
// ============================================================================

/**
 * Generic event bus interface for observability events.
 * Implementations handle buffering, batching, and delivery to exporters.
 */
export interface ObservabilityEventBus<TEvent> {
  /** Emit an event to the bus */
  emit(event: TEvent): void;

  /** Subscribe to events. Returns unsubscribe function. */
  subscribe(handler: (event: TEvent) => void): () => void;

  /** Flush any buffered events */
  flush(): Promise<void>;

  /** Shutdown the bus and release resources */
  shutdown(): Promise<void>;
}

/**
 * Union of all observability event types.
 * Used by the unified ObservabilityBus that handles all signals.
 */
export type ObservabilityEvent =
  | TracingEvent
  | LogEvent
  | MetricEvent
  | ScoreEvent
  | FeedbackEvent
  | FeedbackReplacementEvent
  | FeedbackReviewStatusEvent;

/** Signal whose event was dropped by the observability exporter pipeline. */
export type ObservabilityDropSignal = 'tracing' | 'log' | 'metric' | 'score' | 'feedback';

/**
 * Reason an observability event was dropped by the exporter pipeline.
 *
 * `span-not-updatable`: a span update or end reached storage, but no unended span
 * with that ID was stored (it was never persisted, or it had already ended).
 */
export type ObservabilityDropReason = 'unsupported-storage' | 'retry-exhausted' | 'span-not-updatable';

/** Sanitized error details for observability drop events. */
export interface ObservabilityDropError {
  id?: string;
  domain?: string;
  message: string;
}

/**
 * Structured event emitted when the exporter pipeline drops observability events.
 */
export interface ObservabilityDropEvent {
  type: 'drop';
  signal: ObservabilityDropSignal;
  reason: ObservabilityDropReason;
  count: number;
  timestamp: Date;
  exporterName: string;
  storageName?: string;
  error?: ObservabilityDropError;
}

// ============================================================================
// ObservabilityInstance
// ============================================================================

/**
 * Primary interface for Observability
 */
export interface ObservabilityInstance {
  /**
   * Get current configuration
   */
  getConfig(): Readonly<ObservabilityInstanceConfig>;

  /**
   * Get all exporters
   */
  getExporters(): readonly ObservabilityExporter[];

  /**
   * Get all span output processors
   */
  getSpanOutputProcessors(): readonly SpanOutputProcessor[];

  /**
   * Get the logger instance (for exporters and other components)
   */
  getLogger(): IMastraLogger;

  /**
   * Get the bridge instance if configured
   */
  getBridge(): ObservabilityBridge | undefined;

  /**
   * Start a new span of a specific SpanType
   */
  startSpan<TType extends SpanType>(options: StartSpanOptions<TType>): Span<TType>;

  /**
   * Rebuild a span from exported data for lifecycle operations.
   * Used by durable execution engines (e.g., Inngest) to end/update spans
   * that were created in a previous durable operation.
   *
   * @param cached - The exported span data to rebuild from
   * @returns A span that can have end()/update()/error() called on it
   */
  rebuildSpan<TType extends SpanType>(cached: SpanSnapshot<TType>): Span<TType>;

  /**
   * Force flush any buffered/queued spans from all exporters and the bridge
   * without shutting down the observability instance.
   *
   * This is useful in serverless environments (like Vercel's fluid compute) where
   * you need to ensure all spans are exported before the runtime instance is
   * terminated, while keeping the observability system active for future requests.
   *
   * Unlike shutdown(), flush() does not release resources or prevent future tracing.
   */
  flush(): Promise<void>;

  /**
   * Shutdown tracing and clean up resources
   */
  shutdown(): Promise<void>;

  /**
   * Override setLogger to add tracing specific initialization log
   */
  __setLogger(logger: IMastraLogger): void;

  /**
   * Get a LoggerContext for this instance, optionally correlated to a span.
   * When a span is provided, the returned logger automatically includes
   * the span's traceId, spanId, and other metadata in every log entry.
   * Returns no-op context when logging is not configured on this instance.
   *
   * @param span - Optional span to correlate logs with
   */
  getLoggerContext?(span?: AnySpan): LoggerContext;

  /**
   * Get a MetricsContext for this instance, optionally tagged from a span.
   * When a span is provided, the returned metrics context automatically
   * includes the span's metadata as labels/tags on emitted data points.
   * Returns no-op context when metrics are not configured on this instance.
   *
   * @param span - Optional span to derive metric tags from
   */
  getMetricsContext?(span?: AnySpan): MetricsContext;

  /**
   * Register an additional exporter to this instance at runtime.
   * Duplicate registrations (same instance) are silently ignored.
   *
   * @param exporter - The exporter to register
   */
  registerExporter?(exporter: ObservabilityExporter): void;

  /**
   * Returns the deployment environment propagated from the parent Mastra
   * instance (resolved from `Mastra` config `environment` or `process.env.NODE_ENV`).
   * Used by spans as a fallback when `metadata.environment` isn't set on a
   * specific span.
   */
  getMastraEnvironment?(): string | undefined;

  /**
   * Internal hook used by the parent `Observability` entrypoint to push the
   * resolved Mastra-level environment into this instance during
   * `setMastraContext`. Implementations should store the value for later reads
   * via `getMastraEnvironment()`.
   */
  __setMastraEnvironment?(environment: string | undefined): void;
}

// ============================================================================
// ObservabilityReader
// ============================================================================

/**
 * Answers the app's observability reads from somewhere other than its own storage, such as a
 * hosted Mastra Platform project. The server calls it from its observability read routes after auth
 * and permission checks, so it only sees requests the caller was allowed to make. It never receives
 * writes: adding scores and feedback runs the app's own route, which writes to the app's observability
 * store and hands the record to its exporters. Deletes, trace scoring, replacing feedback and updating
 * its review status answer 501.
 */
export interface ObservabilityReader {
  /**
   * Answer one observability read.
   *
   * @param request Rebuilt by the server from the route's validated params only: the route's method and path; the
   *   query params the route declares; on other methods than GET, the validated fields its body schema declares, as
   *   JSON with `content-type: application/json`. Of the caller's headers, only `accept` is sent. Anything else in
   *   the caller's query string is dropped. Not called for callers without a signed-in user when the app has auth
   *   (they get 403), or for requests scoped by the reserved `organizationId` request-context key: those answer 501 with code
   *   `OBSERVABILITY_READER_UNSUPPORTED`, since the reader's source covers the whole project and can't filter by
   *   the app's tenants.
   * @param context.path The path below the app's `/observability` route prefix, e.g. `/traces/abc`.
   * @param context.environment The app's environment (`mastra.getEnvironment()`).
   */
  handle(request: Request, context: { path: string; environment?: string }): Promise<Response>;
}

// ============================================================================
// ObservabilityEntrypoint
// ============================================================================

export interface ObservabilityEntrypoint {
  flush(): Promise<void>;

  shutdown(): Promise<void>;

  setMastraContext(options: { mastra: Mastra }): void;

  setLogger(options: { logger: IMastraLogger }): void;

  getSelectedInstance(options: ConfigSelectorOptions): ObservabilityInstance | undefined;

  /**
   * Load a persisted trace as a hydrated RecordedTrace object.
   * Returns null when storage is unavailable or the trace does not exist.
   */
  getRecordedTrace?(args: { traceId: string }): Promise<RecordedTrace | null>;

  /**
   * Add a score to a persisted trace or span without hydrating a RecordedTrace.
   * Useful for durable executions that persist only identifiers across serialization boundaries.
   *
   * `traceId` anchors the scored target when available.
   * Include `spanId` when the score is about a specific span.
   * Include `correlationContext` to supply context from live span/trace state.
   * Without it, context resolution depends on the exporter: storage exporters look up
   * local spans, while exporters such as PostHog receive the event without that lookup.
   */
  addScore?(args: {
    traceId?: string;
    spanId?: string;
    correlationContext?: CorrelationContext;
    score: ScoreInput;
  }): Promise<void>;

  /**
   * Add feedback to a persisted trace or span without hydrating a RecordedTrace.
   * Useful for durable executions that persist only identifiers across serialization boundaries.
   *
   * `traceId` anchors the feedback target when available.
   * Include `spanId` when the feedback is about a specific span.
   * Include `correlationContext` to supply context from live span/trace state.
   * Without it, context resolution depends on the exporter: storage exporters look up
   * local spans, while exporters such as PostHog receive the event without that lookup.
   */
  addFeedback?(args: {
    traceId?: string;
    spanId?: string;
    correlationContext?: CorrelationContext;
    feedback: FeedbackInput;
  }): Promise<void>;

  /** Replace complete feedback independently at each supporting exporter. */
  replaceFeedback?(args: FeedbackReplacementInput): Promise<void>;

  /** Update review status independently at each supporting exporter. */
  updateFeedbackReviewStatus?(args: FeedbackReviewStatusInput): Promise<void>;

  /** @internal Notify non-storage exporters after the server has persisted a record. */
  __exportPersistedEvent?(
    event: ScoreEvent | FeedbackEvent | FeedbackReplacementEvent | FeedbackReviewStatusEvent,
  ): Promise<void>;

  /**
   * Returns the proxy responsible for client observability (W3C trace
   * context injection + OTLP/JSON payload reception for spans/logs
   * returned from client-side execution).
   *
   * Returns `undefined` when no implementation is registered (e.g.
   * `NoOpObservability`, or when `@mastra/observability` is not
   * installed). Callers must treat `undefined` as "no cross-boundary
   * client observability" and skip inject/receive accordingly.
   */
  getClientObservabilityProxy?(): ClientObservabilityProxy | undefined;

  /** The reader that answers the app's observability API, when one is configured. */
  getReader?(): ObservabilityReader | undefined;

  // Registry management methods
  registerInstance(name: string, instance: ObservabilityInstance, isDefault?: boolean): void;
  getInstance(name: string): ObservabilityInstance | undefined;
  getDefaultInstance(): ObservabilityInstance | undefined;
  listInstances(): ReadonlyMap<string, ObservabilityInstance>;
  unregisterInstance(name: string): boolean;
  hasInstance(name: string): boolean;
  setConfigSelector(selector: ConfigSelector): void;
  clear(): void;
}

// ============================================================================
// Sampling Strategy
// ============================================================================

/**
 * Sampling strategy types
 */
export enum SamplingStrategyType {
  ALWAYS = 'always',
  NEVER = 'never',
  RATIO = 'ratio',
  CUSTOM = 'custom',
}

/**
 * Sampling strategy configuration.
 * `type` accepts the `SamplingStrategyType` enum or its string value, for example `'ratio'`.
 */
export type SamplingStrategy =
  | { type: `${SamplingStrategyType.ALWAYS}` }
  | { type: `${SamplingStrategyType.NEVER}` }
  | { type: `${SamplingStrategyType.RATIO}`; probability: number }
  | { type: `${SamplingStrategyType.CUSTOM}`; sampler: (options?: CustomSamplerOptions) => boolean };

/**
 * Options passed when using a custom sampler strategy
 */
export interface CustomSamplerOptions {
  requestContext?: RequestContext;
  metadata?: Record<string, any>;
}

// ============================================================================
// Serialization Options
// ============================================================================

/**
 * Options for controlling serialization of span data.
 * These options control how input, output, and attributes are cleaned before export.
 */
export interface SerializationOptions {
  /**
   * Maximum length for string values
   * @default 131072 (128 KB)
   */
  maxStringLength?: number;
  /**
   * Maximum depth for nested objects
   * @default 8
   */
  maxDepth?: number;
  /**
   * Maximum number of items in arrays
   * @default 50
   */
  maxArrayLength?: number;
  /**
   * Maximum number of keys in objects
   * @default 50
   */
  maxObjectKeys?: number;
}

// ============================================================================
// Registry Config
// ============================================================================

/**
 * Configuration for a single observability instance
 */
export interface ObservabilityInstanceConfig {
  /** Unique identifier for this config in the observability registry */
  name: string;
  /** Service name for observability */
  serviceName: string;
  /** Sampling strategy - controls whether tracing is collected (defaults to ALWAYS) */
  sampling?: SamplingStrategy;
  /** Custom exporters */
  exporters?: ObservabilityExporter[];
  /** Custom processors */
  spanOutputProcessors?: SpanOutputProcessor[];
  /** OpenTelemetry bridge for integration with existing OTEL infrastructure */
  bridge?: ObservabilityBridge;
  /** Set to `true` if you want to see spans internal to the operation of mastra */
  includeInternalSpans?: boolean;
  /**
   * Span types to exclude from export. Spans of these types are silently dropped
   * before reaching exporters. This is useful for reducing noise and costs in
   * observability platforms that charge per-span (e.g., Langfuse).
   *
   * @example
   * ```typescript
   * excludeSpanTypes: [SpanType.MODEL_CHUNK, SpanType.MODEL_STEP]
   * ```
   */
  excludeSpanTypes?: SpanType[];
  /**
   * Filter function to control which spans are exported. Return `true` to keep
   * the span, `false` to drop it. This runs after `excludeSpanTypes` and
   * `spanOutputProcessors`, giving you access to the final exported span data
   * for fine-grained filtering by type, attributes, entity, metadata, or any
   * combination.
   *
   * @example
   * ```typescript
   * spanFilter: (span) => {
   *   // Drop all model chunks
   *   if (span.type === SpanType.MODEL_CHUNK) return false;
   *   // Drop the calls of one tool
   *   if (span.type === SpanType.TOOL_CALL && span.entityId === 'get-time') return false;
   *   return true;
   * }
   * ```
   */
  spanFilter?: (span: AnyExportedSpan) => boolean;
  /**
   * RequestContext keys to automatically extract as metadata for all spans
   * created with this observability configuration.
   * Supports dot notation for nested values.
   */
  requestContextKeys?: string[];
  /**
   * Options for controlling serialization of span data (input/output/attributes).
   * Use these to customize truncation limits for large payloads.
   */
  serializationOptions?: SerializationOptions;
}

/**
 * Complete Observability registry configuration
 */
export interface ObservabilityRegistryConfig {
  /** Enables default exporters, with sampling: always, and sensitive data filtering */
  default?: {
    enabled?: boolean;
  };
  /** Map of tracing instance names to their configurations or pre-instantiated instances */
  configs?: Record<string, Omit<ObservabilityInstanceConfig, 'name'> | ObservabilityInstance>;
  /** Optional selector function to choose which tracing instance to use */
  configSelector?: ConfigSelector;
  /** Answers the app's observability API from somewhere other than its own storage. */
  reader?: ObservabilityReader;
}

// ============================================================================
// Config Selector
// ============================================================================

/**
 *  Options passed when using a custom tracing config selector
 */
export interface ConfigSelectorOptions {
  /** Request Context */
  requestContext?: RequestContext;
}

/**
 * Function to select which tracing instance to use for a given span
 * Returns the name of the tracing instance, or undefined to use default
 */
export type ConfigSelector = (
  options: ConfigSelectorOptions,
  availableConfigs: ReadonlyMap<string, ObservabilityInstance>,
) => string | undefined;

// ============================================================================
// Exporter and Bridge Interfaces
// ============================================================================

export interface InitExporterOptions {
  mastra?: Mastra;
  config?: ObservabilityInstanceConfig;
  emitDropEvent?: (event: ObservabilityDropEvent) => void;
}

export interface InitBridgeOptions {
  mastra?: Mastra;
  config?: ObservabilityInstanceConfig;
}

/**
 * Shared Observability event interface for Exporters & Bridges
 */
export interface ObservabilityEvents {
  /** Handle tracing events */
  onTracingEvent?(event: TracingEvent): void | Promise<void>;

  /** Handle log events */
  onLogEvent?(event: LogEvent): void | Promise<void>;

  /** Handle metric events */
  onMetricEvent?(event: MetricEvent): void | Promise<void>;

  /** Handle score events */
  onScoreEvent?(event: ScoreEvent): void | Promise<void>;

  /** Handle full feedback replacements; unsupported exporters ignore them. */
  onFeedbackReplacementEvent?(event: FeedbackReplacementEvent): void | Promise<void>;

  /** Review-only update; unsupported exporters skip it. */
  onFeedbackReviewStatusEvent?(event: FeedbackReviewStatusEvent): void | Promise<void>;

  /** Handle feedback events */
  onFeedbackEvent?(event: FeedbackEvent): void | Promise<void>;

  /** Handle exporter pipeline droppedEvent */
  onDroppedEvent?(event: ObservabilityDropEvent): void | Promise<void>;

  /** Export tracing events */
  exportTracingEvent(event: TracingEvent): Promise<void>;
}

/**
 * Interface for tracing exporters
 */
export interface ObservabilityExporter extends ObservabilityEvents {
  /** Exporter name */
  name: string;

  /**
   * Close a span whose start was exported and whose end was dropped. Exporters
   * that only act on span ends skip it. Bridges get `releaseSpan` instead.
   */
  onSpanFilteredEvent?(event: SpanFilteredEvent): void | Promise<void>;

  /** Initialize exporter with tracing configuration and/or access to Mastra */
  init?(options: InitExporterOptions): void;

  /**
   * A span was rebuilt from a snapshot (`rebuildSpan`). It started elsewhere, usually in another
   * process, so this exporter never saw its `span_started`. Exporters that track parents in memory
   * register it here so the spans created under it in this process attach to it. The span itself
   * is never started, ended or aborted through this exporter. Called at the rebuild and again
   * before each span created under the rebuilt span, so an exporter may forget it in between.
   */
  onSpanRebuilt?(span: AnyExportedSpan): void | Promise<void>;

  /** Sets logger instance on the exporter.  */
  __setLogger?(logger: IMastraLogger): void;

  addScoreToTrace?({
    traceId,
    spanId,
    score,
    reason,
    scorerName,
    metadata,
  }: {
    traceId: string;
    spanId?: string;
    score: number;
    reason?: string;
    scorerName: string;
    metadata?: Record<string, any>;
  }): Promise<void>;

  /**
   * Force flush any buffered/queued spans without shutting down the exporter.
   * This is useful in serverless environments where you need to ensure spans
   * are exported before the runtime instance is terminated, while keeping
   * the exporter active for future requests.
   *
   * Unlike shutdown(), flush() does not release resources or prevent future exports.
   */
  flush(): Promise<void>;

  /** Shutdown exporter */
  shutdown(): Promise<void>;
}

/**
 * Interface for observability bridges
 */
export interface ObservabilityBridge extends ObservabilityEvents {
  /** Bridge name */
  name: string;

  /** Initialize bridge with observability configuration and/or access to Mastra */
  init?(options: InitBridgeOptions): void;

  /** Sets logger instance on the bridge  */
  __setLogger?(logger: IMastraLogger): void;

  /**
   * Execute an async function within the tracing context of a Mastra span.
   * This enables auto-instrumented operations (HTTP, DB) to have correct parent spans
   * in the external tracing system (e.g., OpenTelemetry, DataDog, etc.).
   *
   * @param spanId - The ID of the Mastra span to use as context
   * @param fn - The async function to execute within the span context
   * @returns The result of the function execution
   */
  executeInContext?<T>(spanId: string, fn: () => Promise<T>): Promise<T>;

  /**
   * Execute a synchronous function within the tracing context of a Mastra span.
   * This enables auto-instrumented operations (HTTP, DB) to have correct parent spans
   * in the external tracing system (e.g., OpenTelemetry, DataDog, etc.).
   *
   * @param spanId - The ID of the Mastra span to use as context
   * @param fn - The synchronous function to execute within the span context
   * @returns The result of the function execution
   */
  executeInContextSync?<T>(spanId: string, fn: () => T): T;

  /**
   * Create a span in the bridge's tracing system.
   * Called during Mastra span construction to get bridge-generated identifiers.
   *
   * @param options - Span creation options from Mastra
   * @returns Span identifiers (spanId, traceId, parentSpanId) from bridge, or undefined if creation fails
   */
  createSpan(options: CreateSpanOptions<SpanType>): SpanIds | undefined;

  /**
   * Release any state the bridge holds for a span that ended but will not be
   * exported. Bridges keep per-span state from `createSpan()` until the span
   * ends; span-end events are only emitted for spans that survive export
   * filtering, so without this the state for a span dropped by
   * `excludeSpanTypes`, a `spanFilter`, or a span output processor is never
   * freed.
   *
   * The bridge should only drop its bookkeeping here. It must not end/finish
   * the underlying span, which would export data the user filtered out.
   *
   * @param spanId - The ID of the Mastra span whose bridge state can be dropped
   * @param traceId - The trace the span belonged to, for per-trace bridge state
   */
  releaseSpan?(spanId: string, traceId: string): void;

  /**
   * Force flush any buffered/queued spans without shutting down the bridge.
   * This is useful in serverless environments where you need to ensure spans
   * are exported before the runtime instance is terminated, while keeping
   * the bridge active for future requests.
   *
   * Unlike shutdown(), flush() does not release resources or prevent future exports.
   */
  flush(): Promise<void>;

  /** Shutdown bridge and cleanup resources */
  shutdown(): Promise<void>;
}
