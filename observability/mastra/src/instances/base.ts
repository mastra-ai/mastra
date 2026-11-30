/**
 * BaseObservability - Abstract base class for Observability implementations
 */

import { MastraBase } from '@mastra/core/base';
import type { RequestContext } from '@mastra/core/di';
import { coreFeatures } from '@mastra/core/features';
import type { IMastraLogger } from '@mastra/core/logger';
import { RegisteredLogger } from '@mastra/core/logger';
import { InternalSpans, SpanType, TracingEventType, noOpLoggerContext } from '@mastra/core/observability';
import type {
  Span,
  ObservabilityExporter,
  ObservabilityBridge,
  SpanOutputProcessor,
  TracingEvent,
  AnySpan,
  EndSpanOptions,
  UpdateSpanOptions,
  StartSpanOptions,
  CreateSpanOptions,
  ObservabilityInstance,
  CustomSamplerOptions,
  ExportedSpan,
  SpanSnapshot,
  AnyExportedSpan,
  TraceState,
  TracingOptions,
  CorrelationContext,
  LoggerContext,
  MetricsContext,
  ObservabilityEvent,
  ModelGenerationAttributes,
  UsageStats,
} from '@mastra/core/observability';
import { getNestedValue, setNestedValue } from '@mastra/core/utils';
import { ObservabilityBus } from '../bus';
import type { ObservabilityHandler } from '../bus/route-event';
import type { ObservabilityInstanceConfig } from '../config';
import { SamplingStrategyType } from '../config';
import { LoggerContextImpl } from '../context/logger';
import { MetricsContextImpl } from '../context/metrics';
import { resolveExportedSpanId } from '../ids';
import { emitAutoExtractedMetrics, emitTokenMetricsForUsage } from '../metrics/auto-extract';
import { CardinalityFilter } from '../metrics/cardinality';
import { resolveModelId } from '../model-id';
import { BaseSpan, NoOpSpan } from '../spans';
import type { EndSpanOptionsWithTime } from '../spans/default';
import { isPlainRecord, mergeMetadata, stripUndefined } from '../spans/metadata';
import { addUsageStats } from '../usage';
import { isMastraDeprecatedStorageExporter, shouldSkipStorageExporterOnPlatform } from './platform-policy';

function hasMetadataKey(metadata: unknown, key: string): boolean {
  if (!metadata || typeof metadata !== 'object') {
    return false;
  }

  try {
    return Object.prototype.hasOwnProperty.call(Object.getOwnPropertyDescriptors(metadata), key);
  } catch {
    return true;
  }
}

function injectEnvironmentMetadata(
  metadata: unknown,
  environment: string | undefined,
): Record<string, any> | undefined {
  if (environment === undefined || hasMetadataKey(metadata, 'environment')) {
    return metadata as Record<string, any> | undefined;
  }

  // Only plain records can be merged without losing the original value's shape.
  // A Map, Date, or class instance would otherwise be replaced by `{ environment }`,
  // discarding all user-provided metadata.
  if (metadata && !isPlainRecord(metadata)) {
    return metadata as Record<string, any>;
  }

  return mergeMetadata(metadata, { environment });
}

// ============================================================================
// Abstract Base Class
// ============================================================================

/** One hidden model call, to attribute to the closest exported ancestor span. */
type UsageRollup = {
  hiddenSpan: AnySpan;
  ancestor: AnySpan;
  usage: UsageStats;
  provider?: string;
  model?: string;
  usageIncomplete?: boolean;
};

/**
 * Abstract base class for all Observability implementations in Mastra.
 */
export abstract class BaseObservabilityInstance extends MastraBase implements ObservabilityInstance {
  protected config: ObservabilityInstanceConfig;

  /**
   * Unified event bus for all observability signals.
   * Routes events to registered exporters based on event type.
   */
  protected observabilityBus: ObservabilityBus;

  /**
   * Cardinality filter for metrics label protection.
   */
  protected cardinalityFilter: CardinalityFilter;

  /**
   * Deployment environment propagated from the parent Mastra instance.
   * Set by `Observability.setMastraContext`, read by spans as a fallback when
   * a span's `metadata.environment` isn't set.
   */
  #mastraEnvironment?: string;

  // Construction happens before Mastra installs the application logger.
  #pendingStorageExporterWarnings = new Set<ObservabilityExporter>();
  #hasApplicationLogger = false;

  /**
   * For excluded MODEL_GENERATION spans whose constructor clears `attributes`,
   * we stash the lightweight provider/model from creation options so
   * `captureExcludedModelUsage` can still build cost context.
   */
  #excludedModelMeta = new WeakMap<AnySpan, { provider?: string; model?: string }>();
  // Usage spans stand in for a hidden model call whose metrics the rollup already emitted.
  #usageSpans = new WeakSet<AnySpan>();
  // Usage of hidden model calls, held until the span that parents their usage spans ends.
  #pendingUsage = new WeakMap<AnySpan, UsageRollup[]>();
  // Spans whose start event was exported. Exporters build a span from its start
  // event, so only such a span can parent usage spans.
  #startExported = new WeakSet<AnySpan>();

  constructor(config: ObservabilityInstanceConfig) {
    super({ component: RegisteredLogger.OBSERVABILITY, name: config.serviceName });

    const exporters = config.exporters ?? [];
    const effectiveExporters = exporters.filter(
      exporter => !shouldSkipStorageExporterOnPlatform(exporter, config.retainStorageExporterOnPlatform),
    );

    // Apply defaults for optional fields
    this.config = {
      serviceName: config.serviceName,
      name: config.name,
      sampling: config.sampling ?? { type: SamplingStrategyType.ALWAYS },
      exporters: effectiveExporters,
      retainStorageExporterOnPlatform: config.retainStorageExporterOnPlatform ?? false,
      spanOutputProcessors: config.spanOutputProcessors ?? [],
      bridge: config.bridge ?? undefined,
      includeInternalSpans: config.includeInternalSpans ?? false,
      excludeSpanTypes: config.excludeSpanTypes,
      spanFilter: config.spanFilter,
      requestContextKeys: config.requestContextKeys ?? [],
      serializationOptions: config.serializationOptions,
      logging: config.logging,
    };

    for (const exporter of exporters) {
      if (!effectiveExporters.includes(exporter)) {
        this.warnStorageExporterSkipped(exporter);
      }
    }

    // Initialize cardinality filter for metrics (uses user config or defaults)
    this.cardinalityFilter = new CardinalityFilter(config.cardinality);

    // Initialize the unified ObservabilityBus
    this.observabilityBus = new ObservabilityBus({
      serializationOptions: this.config.serializationOptions,
    });

    for (const exporter of this.exporters) {
      this.observabilityBus.registerExporter(exporter);
    }

    // Register bridge on the bus so it receives all signals (tracing + non-tracing)
    if (this.config.bridge) {
      this.observabilityBus.registerBridge(this.config.bridge);
    }

    // Initialize bridge if present
    if (this.config.bridge?.init) {
      this.config.bridge.init({ config: this.config });
    }
  }

  /**
   * Override setLogger to add Observability specific initialization log
   * and propagate logger to exporters and bridge
   */
  __setLogger(logger: IMastraLogger) {
    super.__setLogger(logger);
    this.#hasApplicationLogger = true;
    for (const exporter of this.#pendingStorageExporterWarnings) {
      this.warnStorageExporterSkipped(exporter);
    }
    this.#pendingStorageExporterWarnings.clear();

    // Propagate logger to all exporters that support it
    this.exporters.forEach(exporter => {
      if (typeof exporter.__setLogger === 'function') {
        exporter.__setLogger(logger);
      }
    });

    // Propagate logger to bridge if present
    if (this.config.bridge?.__setLogger) {
      this.config.bridge.__setLogger(logger);
    }

    // Log Observability initialization details after logger is properly set
    this.logger.debug(
      `[Observability] Initialized [service=${this.config.serviceName}] [instance=${this.config.name}] [sampling=${this.config.sampling?.type}] [bridge=${!!this.config.bridge}]`,
    );
  }

  // ============================================================================
  // Protected getters for clean config access
  // ============================================================================

  protected get exporters(): ObservabilityExporter[] {
    return this.config.exporters || [];
  }

  protected get spanOutputProcessors(): SpanOutputProcessor[] {
    return this.config.spanOutputProcessors || [];
  }

  // ============================================================================
  // Public API - Single type-safe span creation method
  // ============================================================================

  /**
   * Start a new span of a specific SpanType
   *
   * Sampling Decision:
   * - For root spans (no parent): Perform sampling check using the configured strategy
   * - For child spans: Inherit the sampling decision from the parent
   *   - If parent is a NoOpSpan (not sampled), child is also a NoOpSpan
   *   - If parent is a valid span (sampled), child is also sampled
   *
   * This ensures trace-level sampling: either all spans in a trace are sampled or none are.
   * See: https://github.com/mastra-ai/mastra/issues/11504
   */
  startSpan<TType extends SpanType>(options: StartSpanOptions<TType>): Span<TType> {
    const { customSamplerOptions, requestContext, metadata, tracingOptions, ...rest } = options;

    // Determine sampling: inherit from parent or make new decision for root spans
    if (options.parent) {
      // Child span: inherit sampling decision from parent
      // If parent is a NoOpSpan (not sampled), child should also be a NoOpSpan
      if (!options.parent.isValid) {
        return new NoOpSpan<TType>({ ...rest, metadata }, this);
      }
      // Parent is valid (sampled), so child will also be sampled - continue to create actual span
    } else if (!(options.samplingDecision ?? this.shouldSample(customSamplerOptions))) {
      // Root span: perform sampling check

      return new NoOpSpan<TType>({ ...rest, metadata }, this);
    }

    // Compute or inherit TraceState
    let traceState: TraceState | undefined;

    if (options.parent) {
      // Child span: inherit from parent
      traceState = options.parent.traceState;
    } else {
      // Root span: compute new TraceState
      traceState = options.traceState ?? this.computeTraceState(tracingOptions);
    }

    // Merge tracingOptions.metadata with span metadata (tracingOptions.metadata takes precedence for root
    // spans, but a key it merely names with an `undefined` value must not erase the span's own value)
    const tracingMetadata = !options.parent ? tracingOptions?.metadata : undefined;
    const mergedMetadata = mergeMetadata(stripUndefined(metadata), stripUndefined(tracingMetadata));

    // Extract metadata from RequestContext
    const enrichedMetadata = this.extractMetadataFromRequestContext(requestContext, mergedMetadata, traceState);

    // Inject the Mastra-level environment into root-span metadata when nothing
    // upstream provided one. Root-only is sufficient because BaseSpan inherits
    // parent metadata, so descendants pick the value up automatically.
    // Persisting it on metadata (rather than only computing it in
    // getCorrelationContext) is what lets the storage record-builders populate
    // the `environment` column on SpanRecord, which is then read by stored
    // score/feedback events via RecordedSpan / RecordedTrace.addScore.
    const finalMetadata = !options.parent
      ? injectEnvironmentMetadata(enrichedMetadata, this.#mastraEnvironment)
      : enrichedMetadata;

    // Tags are only passed for root spans (no parent)
    const tags = !options.parent ? tracingOptions?.tags : undefined;

    // A caller-supplied name replaces the default entity name on root spans only,
    // so one workflow or agent can label each run for trace lists.
    const name = !options.parent && tracingOptions?.rootSpanName ? tracingOptions.rootSpanName : rest.name;

    // Extract traceId and parent ids from tracingOptions for root spans (no parent)
    // These allow nested workflows to join the parent workflow's trace.
    // tracingOptions.parentSpanId is the public external-correlation channel,
    // so it feeds externalParentSpanId — not Mastra's own parent link.
    const traceId = !options.parent ? (options.traceId ?? tracingOptions?.traceId) : options.traceId;
    const parentSpanId = options.parentSpanId;
    const externalParentSpanId = !options.parent
      ? (options.externalParentSpanId ?? tracingOptions?.parentSpanId)
      : options.externalParentSpanId;

    const span = this.createSpan<TType>({
      ...rest,
      name,
      traceId,
      parentSpanId,
      externalParentSpanId,
      metadata: finalMetadata,
      traceState,
      tags,
      requestContext,
    });

    // nestUnderParent only holds when the run really joined the requested trace
    // under the requested parent. The span drops invalid ids and a bridge can
    // pick its own trace; the run then owns its trace and keeps its summary.
    if (
      !options.parent &&
      traceState?.nestedUnderParent &&
      (!tracingOptions?.traceId ||
        span.traceId !== tracingOptions.traceId ||
        !tracingOptions.parentSpanId ||
        !(span instanceof BaseSpan) ||
        span.externalParentSpanId !== tracingOptions.parentSpanId)
    ) {
      const { nestedUnderParent: _ignored, ...ownTraceState } = traceState;
      span.traceState = ownTraceState;
      this.logger.debug(
        '[Observability] Ignoring tracingOptions.nestUnderParent: the run did not join the requested trace under the requested parent',
      );
    }

    // For excluded or hidden MODEL_GENERATION spans the constructor clears
    // attributes, losing provider/model needed for cost estimation. Stash them
    // from the original creation options so captureExcludedModelUsage and
    // captureModelUsageRollup can use them.
    if (
      rest.type === SpanType.MODEL_GENERATION &&
      (this.config.excludeSpanTypes?.includes(SpanType.MODEL_GENERATION) ||
        (span.isInternal && !this.config.includeInternalSpans))
    ) {
      const attrs = rest.attributes as ModelGenerationAttributes | undefined;
      const model = resolveModelId(attrs?.responseModel, attrs?.model);
      if (attrs?.provider || model) {
        this.#excludedModelMeta.set(span, { provider: attrs?.provider, model });
      }
    }

    if (span.isEvent) {
      this.emitSpanEnded(span);
    } else {
      // Automatically wire up tracing lifecycle
      this.wireSpanLifecycle(span);

      // Emit span started event
      this.emitSpanStarted(span);
    }

    return span;
  }

  /**
   * Rebuild a span from exported data for lifecycle operations.
   * Used by durable execution engines (e.g., Inngest) to end/update spans
   * that were created in a previous durable operation.
   *
   * The rebuilt span:
   * - Does NOT emit SPAN_STARTED (assumes original span already did)
   * - Can have end(), update(), error() called on it
   * - Will emit SPAN_ENDED or SPAN_UPDATED when those methods are called
   *
   * @param cached - The span snapshot to rebuild from
   * @returns A span that can have lifecycle methods called on it
   */
  rebuildSpan<TType extends SpanType>(cached: SpanSnapshot<TType>): Span<TType> {
    // Durable snapshots of unsampled spans must stay unsampled when rebuilt.
    if (cached.id === 'no-op' && cached.traceId === 'no-op-trace') {
      return new NoOpSpan<TType>({ name: cached.name, type: cached.type, traceState: cached.traceState }, this);
    }
    // Create span with existing IDs from cached data
    const span = this.createSpan<TType>({
      name: cached.name,
      type: cached.type,
      traceId: cached.traceId,
      spanId: cached.id,
      parentSpanId: cached.parentSpanId,
      externalParentSpanId: cached.externalParentSpanId,
      resumedFromSpanId: cached.resumedFromSpanId,
      outcome: cached.outcome,
      stopReason: cached.stopReason,
      stopReasonContext: cached.stopReasonContext,
      links: cached.links,
      startTime: cached.startTime instanceof Date ? cached.startTime : new Date(cached.startTime),
      input: cached.input,
      attributes: cached.attributes,
      metadata: cached.metadata,
      entityType: cached.entityType,
      entityId: cached.entityId,
      entityName: cached.entityName,
      tags: cached.tags,
      tracingPolicy: cached.isInternal ? { internal: InternalSpans.ALL } : undefined,
      traceState: this.rebuildTraceState(cached),
    });

    // The rebuilt span has no live parent, so restore the lineage computed before export
    if (span instanceof BaseSpan) {
      span.restoreEntityLineage(cached);
      span.restoreErrorCount(cached);
      span.requestContext = cached.requestContext;
    }

    // Rebuilding an existing completed segment must not reopen its outcome.
    if (cached.endTime) {
      span.endTime = cached.endTime instanceof Date ? cached.endTime : new Date(cached.endTime);
      span.output = cached.output;
      span.errorInfo = cached.errorInfo;
    }

    // Wire up lifecycle events (but skip SPAN_STARTED since it was already emitted)
    this.wireSpanLifecycle(span);
    // The process that created the span emitted its start event.
    if (!this.isFilteredFromExport(span)) this.#startExported.add(span);

    return span;
  }

  /**
   * Restore the trace-level rules for a rebuilt span. Spans saved with
   * `exportSpan()` before `snapshot()` existed fall back to the instance's
   * configured keys, so an in-flight durable run keeps at least those across an upgrade.
   */
  private rebuildTraceState<TType extends SpanType>(cached: SpanSnapshot<TType>): TraceState | undefined {
    if (cached.traceState) return cached.traceState;
    const fallback = this.computeTraceState();
    if (!cached.nestedUnderParent) return fallback;
    return { requestContextKeys: fallback?.requestContextKeys ?? [], nestedUnderParent: true };
  }

  // ============================================================================
  // Abstract Methods - Must be implemented by concrete classes
  // ============================================================================

  /**
   * Create a new span (called after sampling)
   *
   * Implementations should:
   * 1. Create a plain span with the provided attributes
   * 2. Return the span - base class handles all tracing lifecycle automatically
   *
   * The base class will automatically:
   * - Set trace relationships
   * - Wire span lifecycle callbacks
   * - Emit span_started event
   */
  protected abstract createSpan<TType extends SpanType>(options: CreateSpanOptions<TType>): Span<TType>;

  // ============================================================================
  // Configuration Management
  // ============================================================================

  /**
   * Get current configuration
   */
  getConfig(): Readonly<ObservabilityInstanceConfig> {
    return { ...this.config };
  }

  /**
   * Returns the deployment environment propagated from the parent Mastra instance.
   * Spans use this as a fallback when `metadata.environment` isn't set.
   */
  getMastraEnvironment(): string | undefined {
    return this.#mastraEnvironment;
  }

  /**
   * Internal hook used by `Observability.setMastraContext` to push the
   * resolved Mastra-level environment into this instance.
   */
  __setMastraEnvironment(environment: string | undefined): void {
    this.#mastraEnvironment = environment;
  }

  // ============================================================================
  // Plugin Access
  // ============================================================================

  /**
   * Get all exporters
   */
  getExporters(): readonly ObservabilityExporter[] {
    return [...this.exporters];
  }

  private warnStorageExporterSkipped(exporter: ObservabilityExporter): void {
    if (!this.#hasApplicationLogger) {
      this.#pendingStorageExporterWarnings.add(exporter);
      return;
    }
    this.logger.warn(
      isMastraDeprecatedStorageExporter(exporter)
        ? 'Deprecated DefaultExporter skipped on Mastra Platform. Use MastraStorageExporter with retainStorageExporterOnPlatform: true for remote storage export.'
        : 'Storage exporter skipped on Mastra Platform. Set retainStorageExporterOnPlatform: true on this observability config to allow remote storage export.',
      {
        exporterName: exporter.name,
        serviceName: this.config.serviceName,
        instanceName: this.config.name,
      },
    );
  }

  /**
   * Register an additional exporter at runtime.
   * Adds to both the bus (for event routing) and the config (for getExporters).
   */
  registerExporter(exporter: ObservabilityExporter): void {
    if (shouldSkipStorageExporterOnPlatform(exporter, this.config.retainStorageExporterOnPlatform)) {
      this.warnStorageExporterSkipped(exporter);
      return;
    }

    this.observabilityBus.registerExporter(exporter);
    this.config.exporters ??= [];
    if (this.config.exporters.includes(exporter)) {
      return;
    }
    this.config.exporters.push(exporter);

    if (typeof exporter.__setLogger === 'function') {
      exporter.__setLogger(this.logger);
    }
  }

  /**
   * Get all span output processors
   */
  getSpanOutputProcessors(): readonly SpanOutputProcessor[] {
    return [...this.spanOutputProcessors];
  }

  /**
   * Get the bridge instance if configured
   */
  getBridge(): ObservabilityBridge | undefined {
    return this.config.bridge;
  }

  /**
   * Get the logger instance (for exporters and other components)
   */
  getLogger() {
    return this.logger;
  }

  /**
   * Get the ObservabilityBus for this instance.
   * The bus routes all observability events (tracing, logs, metrics, scores, feedback)
   * to registered exporters based on event type.
   */
  getObservabilityBus(): ObservabilityBus {
    return this.observabilityBus;
  }

  // ============================================================================
  // Context-factory bridge methods
  // ============================================================================

  /**
   * Minimal correlation context for span-less logger and metrics contexts,
   * so their signals still carry the Mastra-level environment and serviceName
   * instead of persisting null.
   */
  private buildFallbackCorrelationContext(): CorrelationContext {
    return {
      environment: this.#mastraEnvironment,
      serviceName: this.config.serviceName,
    };
  }

  /**
   * Get a LoggerContext correlated to a span.
   * Called by the context-factory in core (deriveLoggerContext) so that
   * `observabilityContext.loggerVNext` is a real logger instead of no-op.
   */
  getLoggerContext(span?: AnySpan): LoggerContext {
    if (this.config.logging?.enabled === false) {
      return noOpLoggerContext;
    }

    const correlationContext = span?.getCorrelationContext?.() ?? this.buildFallbackCorrelationContext();
    // Pass metadata through untouched: LoggerContextImpl snapshots it in its
    // constructor, so cloning here would deep-copy span metadata twice.
    const metadata: Record<string, unknown> | undefined = span?.metadata;

    return new LoggerContextImpl({
      traceId: span?.traceId,
      // Resolve to a spanId that actually reaches exporters; a raw span.id may
      // belong to an internal/excluded span that is never exported, leaving
      // signals referencing a span that doesn't exist downstream.
      spanId: resolveExportedSpanId(span),
      correlationContext,
      metadata,
      observabilityBus: this.observabilityBus,
      minLevel: this.config.logging?.level,
    });
  }

  /**
   * Get a MetricsContext correlated to a span.
   * Called by the context-factory in core (deriveMetricsContext) so that
   * `observabilityContext.metrics` is a real metrics context instead of no-op.
   */
  getMetricsContext(span?: AnySpan): MetricsContext {
    const correlationContext = span?.getCorrelationContext?.() ?? this.buildFallbackCorrelationContext();
    // Pass metadata through untouched: MetricsContextImpl snapshots it in its
    // constructor, so cloning here would deep-copy span metadata twice.
    const metadata: Record<string, unknown> | undefined = span?.metadata;

    return new MetricsContextImpl({
      traceId: span?.traceId,
      // See getLoggerContext: only reference spanIds that reach exporters.
      spanId: resolveExportedSpanId(span),
      correlationContext,
      metadata,
      cardinalityFilter: this.cardinalityFilter,
      observabilityBus: this.observabilityBus,
    });
  }

  /**
   * Emit any observability event through the bus.
   * The bus routes the event to the appropriate handler on each registered exporter,
   * and for tracing events triggers auto-extracted metrics.
   */
  protected emitObservabilityEvent(event: ObservabilityEvent): void {
    this.observabilityBus.emit(event);
  }

  /**
   * Internal hook used by RecordedTrace/RecordedSpan hydration to route
   * non-tracing annotation events back through the normal exporter pipeline.
   */
  __emitRecordedEvent(event: ObservabilityEvent, shouldHandle?: (handler: ObservabilityHandler) => boolean): void {
    if (shouldHandle) {
      this.observabilityBus.emit(event, shouldHandle);
    } else {
      this.emitObservabilityEvent(event);
    }
  }

  /**
   * Internal hook used by the client observability proxy (`client/`)
   * to route already-validated events through the normal bus without
   * going through the live span lifecycle. The caller is responsible
   * for constructing well-formed `ExportedSpan`s/`ExportedLog`s and
   * for any validation needed.
   */
  __receiveExternalEvent(event: ObservabilityEvent): void {
    this.emitObservabilityEvent(event);
  }

  // ============================================================================
  // Span Lifecycle Management
  // ============================================================================

  /**
   * Automatically wires up Observability lifecycle events for any span
   * This ensures all spans emit events regardless of implementation
   */
  private wireSpanLifecycle<TType extends SpanType>(span: Span<TType>): void {
    // Skip wiring for filtered internal spans, except MODEL_GENERATION —
    // those need the wrap so captureModelUsageRollup can intercept usage
    // before originalEnd discards it. Other internal types (AGENT_RUN,
    // WORKFLOW_RUN, MODEL_STEP, MODEL_CHUNK, …) carry nothing to roll up,
    // and skipping the closure-per-span cost matters in streaming hot
    // paths like per-chunk MODEL_CHUNK spans.
    if (!this.config.includeInternalSpans && span.isInternal && span.type !== SpanType.MODEL_GENERATION) {
      return;
    }

    // Store original methods
    const originalEnd = span.end.bind(span);
    const originalUpdate = span.update.bind(span);

    // Wrap methods to automatically emit tracing events
    span.end = (options?: EndSpanOptions<TType>) => {
      if (span.isEvent) {
        this.logger.warn(`End event is not available on event spans`);
        return;
      }

      if (span.endTime) {
        return;
      }

      // Capture rollup usage BEFORE originalEnd runs: excluded spans
      // drop end-time attributes (see DefaultSpan#end), so the only
      // place to read MODEL_GENERATION usage for a filtered span is the
      // end() options being passed in right now.
      const rollupTarget = this.captureModelUsageRollup(span, options);
      const excludedModelUsage = this.captureExcludedModelUsage(span, options);

      originalEnd(options);

      if (rollupTarget) {
        this.applyUsageRollup(rollupTarget);
      }

      this.emitSpanEnded(span, excludedModelUsage);
    };

    span.update = (options: UpdateSpanOptions<TType>) => {
      if (span.isEvent) {
        this.logger.warn(`Update() is not available on event spans`);
        return;
      }
      originalUpdate(options);
      this.emitSpanUpdated(span);
    };
  }

  // ============================================================================
  // Utility Methods
  // ============================================================================

  /**
   * Check if a trace should be sampled
   */
  protected shouldSample(options?: CustomSamplerOptions): boolean {
    // Check built-in sampling strategy
    const { sampling } = this.config;

    switch (sampling?.type) {
      case undefined:
        return true;
      case SamplingStrategyType.ALWAYS:
        return true;
      case SamplingStrategyType.NEVER:
        return false;
      case SamplingStrategyType.RATIO:
        if (sampling.probability === undefined || sampling.probability < 0 || sampling.probability > 1) {
          this.logger.warn(
            `Invalid sampling probability: ${sampling.probability}. Expected value between 0 and 1. Defaulting to no sampling.`,
          );
          return false;
        }
        return Math.random() < sampling.probability;
      case SamplingStrategyType.CUSTOM:
        return sampling.sampler(options);
      default:
        throw new Error(`Sampling strategy type not implemented: ${(sampling as any).type}`);
    }
  }

  /**
   * Compute TraceState for a new trace based on configured and per-request keys
   */
  protected computeTraceState(tracingOptions?: TracingOptions): TraceState | undefined {
    const configuredKeys = this.config.requestContextKeys ?? [];
    const additionalKeys = tracingOptions?.requestContextKeys ?? [];

    // Merge: configured + additional. A resume passes the saved trace state's keys back in, which
    // already hold the configured ones.
    const allKeys = [...new Set([...configuredKeys, ...additionalKeys])];

    const hideInput = tracingOptions?.hideInput;
    const hideOutput = tracingOptions?.hideOutput;

    // startSpan() drops this again when the span does not end up under the
    // requested parent.
    const nestedUnderParent = tracingOptions?.nestUnderParent === true;

    // Return undefined if no TraceState properties are needed
    if (allKeys.length === 0 && !hideInput && !hideOutput && !nestedUnderParent) {
      return undefined;
    }

    return {
      requestContextKeys: allKeys,
      ...(hideInput !== undefined && { hideInput }),
      ...(hideOutput !== undefined && { hideOutput }),
      ...(nestedUnderParent && { nestedUnderParent }),
    };
  }

  /**
   * Extract metadata from RequestContext using TraceState
   */
  protected extractMetadataFromRequestContext(
    requestContext: RequestContext | undefined,
    explicitMetadata: Record<string, any> | undefined,
    traceState: TraceState | undefined,
  ): Record<string, any> | undefined {
    if (!requestContext || !traceState || traceState.requestContextKeys.length === 0) {
      return explicitMetadata;
    }

    const extracted = this.extractKeys(requestContext, traceState.requestContextKeys);

    // Only return an object if we have extracted or explicit metadata
    if (Object.keys(extracted).length === 0 && !explicitMetadata) {
      return undefined;
    }

    // Explicit metadata always wins, but a key it merely names with an
    // `undefined` value must not erase the extracted RequestContext value.
    return mergeMetadata(extracted, stripUndefined(explicitMetadata));
  }

  /**
   * Extract specific keys from RequestContext
   */
  protected extractKeys(requestContext: RequestContext, keys: string[]): Record<string, any> {
    const result: Record<string, any> = {};

    for (const key of keys) {
      // Handle dot notation: get first part from RequestContext, then navigate nested properties
      const parts = key.split('.');
      const rootKey = parts[0]!; // parts[0] always exists since key is a non-empty string
      const value = requestContext.get(rootKey);

      if (value !== undefined) {
        // If there are nested parts, extract them from the value
        if (parts.length > 1) {
          const nestedPath = parts.slice(1).join('.');
          const nestedValue = getNestedValue(value, nestedPath);
          if (nestedValue !== undefined) {
            setNestedValue(result, key, nestedValue);
          }
        } else {
          // Simple key, set directly
          setNestedValue(result, key, value);
        }
      }
    }

    return result;
  }

  /**
   * Process a span through all output processors
   */
  private processSpan(span?: AnySpan): AnySpan | undefined {
    for (const processor of this.spanOutputProcessors) {
      if (!span) {
        break;
      }

      try {
        const processed = processor.process(span);
        // exportSpan/isValid are instance members of the live span, so a copy
        // can't be exported: a plain copy throws for started/updated spans and is
        // silently dropped for ended spans, and a copy that forwards exportSpan
        // exports the original's unredacted data. Require the same instance.
        if (processed !== undefined && processed !== span) {
          this.logger.error(
            `[Observability] Processor error [name=${processor.name}]: process() must return the span it received (or undefined to drop it), not a copy. Span dropped.`,
          );
          return undefined;
        }
        span = processed;
      } catch (error) {
        this.logger.error(`[Observability] Processor error [name=${processor.name}]`, error);
        // Continue with other processors
      }
    }

    return span;
  }

  // ============================================================================
  // Event-driven Export Methods
  // ============================================================================

  /** Process a span through output processors and export it, returning undefined if filtered out. */
  getSpanForExport(span: AnySpan): AnyExportedSpan | undefined {
    if (!span.isValid) return undefined;
    if (span.isInternal && !this.config.includeInternalSpans) return undefined;

    // Check excludeSpanTypes before processing
    if (this.config.excludeSpanTypes?.includes(span.type)) return undefined;

    const processedSpan = this.processSpan(span);
    const exportedSpan = processedSpan?.exportSpan(this.config.includeInternalSpans);
    if (!exportedSpan) return undefined;

    // Apply spanFilter on the exported span data
    if (this.config.spanFilter) {
      try {
        if (!this.config.spanFilter(exportedSpan)) return undefined;
      } catch (error) {
        this.logger.error(`[Observability] spanFilter error`, error);
        // On filter error, keep the span to avoid silent data loss
      }
    }

    return exportedSpan;
  }

  /** Export an already-processed span, returning undefined if filtered out. */
  private getProcessedSpanForExport(span: AnySpan): AnyExportedSpan | undefined {
    if (!span.isValid) return undefined;
    if (span.isInternal && !this.config.includeInternalSpans) return undefined;

    if (this.config.excludeSpanTypes?.includes(span.type)) return undefined;

    const exportedSpan = span.exportSpan(this.config.includeInternalSpans);
    if (!exportedSpan) return undefined;

    if (this.config.spanFilter) {
      try {
        if (!this.config.spanFilter(exportedSpan)) return undefined;
      } catch (error) {
        this.logger.error(`[Observability] spanFilter error`, error);
        // On filter error, keep the span to avoid silent data loss
      }
    }

    return exportedSpan;
  }

  /**
   * Emit a span started event.
   * Routes through the ObservabilityBus so exporters receive it via onTracingEvent.
   */
  protected emitSpanStarted(span: AnySpan): void {
    const exportedSpan = this.getSpanForExport(span);
    if (exportedSpan) {
      this.#startExported.add(span);
      const event: TracingEvent = { type: TracingEventType.SPAN_STARTED, exportedSpan };
      this.emitTracingEvent(event);
    }
  }

  /**
   * Emit a span ended event (called automatically when spans end).
   * Emits any auto-extracted metrics while the live span tree is still available,
   * then routes the exported tracing event through the ObservabilityBus.
   */
  protected emitSpanEnded(
    span: AnySpan,
    excludedModelUsage?: { usage: UsageStats; provider?: string; model?: string; usageIncomplete?: boolean },
  ): void {
    let processedSpan: AnySpan | undefined;
    let spanWasProcessed = false;

    // Emit metrics independently of export filtering: users who exclude span
    // types (e.g. AGENT_RUN, TOOL_CALL) to cut per-span costs should still get
    // duration, token, and cost metrics. Processors still run first so metric
    // metadata gets the same redaction/transforms as exported spans.
    if (span.isValid && !(span.isInternal && !this.config.includeInternalSpans)) {
      processedSpan = this.processSpan(span);
      spanWasProcessed = true;

      try {
        if (processedSpan && !this.#usageSpans.has(span)) {
          emitAutoExtractedMetrics(processedSpan, this.getMetricsContext(processedSpan));
          const processedAttrs = processedSpan.attributes as ModelGenerationAttributes | undefined;
          if (excludedModelUsage && !processedAttrs?.usage) {
            emitTokenMetricsForUsage(
              excludedModelUsage.usage,
              excludedModelUsage.provider,
              excludedModelUsage.model,
              excludedModelUsage.usageIncomplete,
              this.getMetricsContext(processedSpan),
            );
          }
        }
      } catch (err) {
        this.logger.error('[Observability] Auto-extraction error:', err);
      }
    }

    const exportedSpan = spanWasProcessed
      ? processedSpan
        ? this.getProcessedSpanForExport(processedSpan)
        : undefined
      : this.getSpanForExport(span);

    const pendingUsage = this.#pendingUsage.get(span);
    if (pendingUsage) {
      this.#pendingUsage.delete(span);
      // Before this span's end event, so exporters see the children before their parent ends.
      // A span whose start was filtered still parents them when no span above
      // can, for exporters that build spans from end events.
      const movedUp =
        !(exportedSpan && this.#startExported.has(span)) && this.queueUsageSpans(span.parent, pendingUsage);
      if (exportedSpan && !movedUp) for (const rollup of pendingUsage) this.exportUsageSpans(span, rollup);
    }

    if (exportedSpan) {
      const event: TracingEvent = { type: TracingEventType.SPAN_ENDED, exportedSpan };
      this.emitTracingEvent(event);
      return;
    }

    // The span ended but was filtered out, so no bridge will see its end event.
    // Tell the bridge directly so it can drop the state it created for this span.
    this.releaseBridgeSpan(span);
  }

  /**
   * Release bridge state for a span that ended without being exported.
   */
  private releaseBridgeSpan(span: AnySpan): void {
    const bridge = this.getBridge();
    if (!bridge?.releaseSpan) return;

    try {
      bridge.releaseSpan(span.id, span.traceId);
    } catch (error) {
      this.logger.error(`[Observability] Bridge releaseSpan error [spanId=${span.id}]`, error);
    }
  }

  /**
   * Emit a span updated event.
   * Routes through the ObservabilityBus so exporters receive it via onTracingEvent.
   */
  protected emitSpanUpdated(span: AnySpan): void {
    const exportedSpan = this.getSpanForExport(span);
    if (exportedSpan) {
      const event: TracingEvent = { type: TracingEventType.SPAN_UPDATED, exportedSpan };
      this.emitTracingEvent(event);
    }
  }

  /**
   * When an internal MODEL_GENERATION span ends, capture the rollup payload
   * (usage, provider, model, target ancestor) needed to attribute its cost
   * to the closest exported ancestor span. Returns undefined when no rollup
   * applies — non-MODEL_GENERATION spans, spans that will be exported, or
   * spans whose usage isn't available at end time.
   */
  private captureModelUsageRollup<TType extends SpanType>(
    span: Span<TType>,
    endOptions: EndSpanOptions<TType> | undefined,
  ): UsageRollup | undefined {
    if (span.type !== SpanType.MODEL_GENERATION) return undefined;
    // If the span itself will be exported, the existing auto-extract pipeline
    // emits its metrics; nothing to roll up.
    if (!span.isInternal || this.config.includeInternalSpans) return undefined;
    // A usage span is the result of a rollup, so it never starts another one.
    if (this.#usageSpans.has(span)) return undefined;

    // For excluded spans, end() options carry the only copy of attributes —
    // the live span discards them in DefaultSpan#end. The liveAttrs fallback
    // is dead for the default implementation but kept for non-DefaultSpan
    // Span implementations that might preserve attributes on excluded spans.
    const endAttrs = (endOptions?.attributes as ModelGenerationAttributes | undefined) ?? undefined;
    const liveAttrs = span.attributes as ModelGenerationAttributes | undefined;
    const usage = endAttrs?.usage ?? liveAttrs?.usage;
    if (!usage) return undefined;

    const ancestor = this.findExportedAncestor(span);
    if (!ancestor) return undefined;

    // The constructor clears the start-time attributes of a hidden span, so
    // provider and model come from the creation-time stash.
    const stashed = this.#excludedModelMeta.get(span);
    const provider = endAttrs?.provider ?? liveAttrs?.provider ?? stashed?.provider;
    const model = resolveModelId(
      endAttrs?.responseModel,
      endAttrs?.model,
      liveAttrs?.responseModel,
      liveAttrs?.model,
      stashed?.model,
    );
    const usageIncomplete = endAttrs?.usageIncomplete ?? liveAttrs?.usageIncomplete;

    return { hiddenSpan: span, ancestor, usage, provider, model, usageIncomplete };
  }

  /**
   * When a non-internal MODEL_GENERATION span is excluded by `excludeSpanTypes`,
   * the BaseSpan constructor clears start-time attributes and DefaultSpan.end()
   * drops end-time attributes before auto-extraction can read them. Capture
   * usage from end options and provider/model from the creation-time stash so
   * token and cost metrics still emit even though the trace span is filtered out.
   */
  private captureExcludedModelUsage<TType extends SpanType>(
    span: Span<TType>,
    endOptions: EndSpanOptions<TType> | undefined,
  ): { usage: UsageStats; provider?: string; model?: string; usageIncomplete?: boolean } | undefined {
    if (span.type !== SpanType.MODEL_GENERATION) return undefined;
    if (span.isInternal) return undefined;
    if (!this.config.excludeSpanTypes?.includes(SpanType.MODEL_GENERATION)) return undefined;

    const endAttrs = (endOptions?.attributes as ModelGenerationAttributes | undefined) ?? undefined;
    const liveAttrs = span.attributes as ModelGenerationAttributes | undefined;
    const usage = endAttrs?.usage ?? liveAttrs?.usage;
    if (!usage) return undefined;

    // For excluded spans, the constructor clears start-time attributes
    // (provider, model). Fall back to the stash populated at creation time.
    const stashed = this.#excludedModelMeta.get(span);
    const provider = endAttrs?.provider ?? liveAttrs?.provider ?? stashed?.provider;
    const model = resolveModelId(
      endAttrs?.responseModel,
      endAttrs?.model,
      liveAttrs?.responseModel,
      liveAttrs?.model,
      stashed?.model,
    );
    const usageIncomplete = endAttrs?.usageIncomplete ?? liveAttrs?.usageIncomplete;

    return { usage, provider, model, usageIncomplete };
  }

  /**
   * Accumulate usage onto the ancestor's `internalUsage` attribute (for trace
   * UI visibility) and emit auto-extracted token metrics now, using the
   * ancestor's metrics context so cost / token labels point at the visible
   * span instead of the hidden agent that incurred them. Then export one
   * usage span, so trace exporters can price the hidden model call.
   */
  private applyUsageRollup(target: UsageRollup): void {
    const { ancestor, usage, provider, model, usageIncomplete } = target;

    // Mutate the live ancestor's attributes directly. BaseSpan's constructor
    // guarantees `attributes` is always at least `{}` (see spans/base.ts),
    // and the ancestor hasn't ended yet (we're inside a descendant's end()),
    // so the export will pick up the mutated field.
    const attrs = ancestor.attributes as { internalUsage?: UsageStats };
    attrs.internalUsage = addUsageStats(attrs.internalUsage, usage);

    try {
      emitTokenMetricsForUsage(usage, provider, model, usageIncomplete, this.getMetricsContext(ancestor));
    } catch (err) {
      this.logger.error('[Observability] Usage rollup metric emission error:', err);
    }

    this.queueUsageSpans(target.ancestor, [target]);
  }

  /**
   * Hold the usage spans of hidden model calls until the closest open span
   * that can parent them ends. Only then is it known whether both its start
   * and its end are exported, because `spanFilter` sees each event of a span,
   * and usage spans under a span missing from the trace would be orphans. A
   * span that already ended can take no child: its exporters have closed it.
   */
  private queueUsageSpans(from: AnySpan | undefined, rollups: UsageRollup[]): boolean {
    let parent = from;
    while (parent && (parent.endTime || this.isFilteredFromExport(parent))) parent = parent.parent;
    if (!parent) return false;
    const pending = this.#pendingUsage.get(parent);
    if (pending) pending.push(...rollups);
    else this.#pendingUsage.set(parent, [...rollups]);
    return true;
  }

  /**
   * Export the usage spans of one hidden model call under its exported parent:
   * a MODEL_GENERATION span and a MODEL_INFERENCE span, with the model,
   * provider and usage of the call, and no input or output. Trace exporters
   * price model spans only, so without them the cost of the call does not
   * reach them.
   */
  private exportUsageSpans(
    parent: AnySpan,
    { hiddenSpan, usage, provider, model, usageIncomplete }: UsageRollup,
  ): void {
    const endTime = hiddenSpan.endTime;
    try {
      const usageSpan = parent.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: hiddenSpan.name,
        startTime: hiddenSpan.startTime,
        attributes: { provider, model, usageOnly: true },
      });
      this.#usageSpans.add(usageSpan);

      // Exporters read the usage of a model call from different spans: some
      // from MODEL_GENERATION, the OpenTelemetry-based ones from MODEL_INFERENCE.
      // The inference span is a sibling, not a child: an exporter can create
      // these two short spans in any order, and a LangSmith child run inherits
      // the usage of its parent run, which prices the call twice.
      if (coreFeatures.has('model-inference-span')) {
        const inferenceSpan = parent.createChildSpan({
          type: SpanType.MODEL_INFERENCE,
          name: 'inference: 0',
          startTime: hiddenSpan.startTime,
          attributes: { provider, model, usageOnly: true },
        });
        this.#usageSpans.add(inferenceSpan);
        inferenceSpan.end({ attributes: { usage }, endTime } as EndSpanOptionsWithTime<SpanType.MODEL_INFERENCE>);
      }

      usageSpan.end({
        attributes: { usage, usageIncomplete },
        endTime,
      } as EndSpanOptionsWithTime<SpanType.MODEL_GENERATION>);
    } catch (err) {
      this.logger.error('[Observability] Usage span export error:', err);
    }
  }

  /**
   * Walk up the parent chain to find the closest ancestor that will actually
   * reach exporters. Skips both internal-filtered ancestors and ancestors
   * whose type matches `excludeSpanTypes`, so the rollup target is one whose
   * mutated `internalUsage` attribute is visible in exported traces.
   *
   * Note: this does not preemptively run `spanFilter` — that filter can be
   * async and have side effects, so the rare case of a `spanFilter`-dropped
   * ancestor falls through.
   */
  private findExportedAncestor(span: AnySpan): AnySpan | undefined {
    let ancestor: AnySpan | undefined = span.parent;
    while (ancestor && this.isFilteredFromExport(ancestor)) {
      ancestor = ancestor.parent;
    }
    return ancestor;
  }

  /**
   * Returns true when a span would be dropped by `getSpanForExport` for a
   * reason cheap to check up-front (internal-span filtering or
   * `excludeSpanTypes`). Used by `findExportedAncestor` to skip rollup
   * targets that would silently lose their `internalUsage` attribute.
   */
  private isFilteredFromExport(span: AnySpan): boolean {
    if (span.isInternal && !this.config.includeInternalSpans) return true;
    if (this.config.excludeSpanTypes?.includes(span.type)) return true;
    return false;
  }

  /**
   * Emit a tracing event through the bus.
   *
   * The bus routes the event to each registered exporter's and bridge's
   * onTracingEvent handler.
   */
  private emitTracingEvent(event: TracingEvent): void {
    this.observabilityBus.emit(event);
  }

  /**
   * Export tracing event through all exporters and bridge.
   *
   * @deprecated Prefer emitTracingEvent() which routes through the bus.
   * Kept for backward compatibility with subclasses that may override it.
   */
  protected async exportTracingEvent(event: TracingEvent): Promise<void> {
    // Collect all export targets
    const targets: Array<{ name: string; exportTracingEvent: (event: TracingEvent) => Promise<void> }> = [
      ...this.exporters,
    ];

    // Add bridge if present
    if (this.config.bridge) {
      targets.push(this.config.bridge);
    }

    // Export to all targets
    const exportPromises = targets.map(async target => {
      try {
        await target.exportTracingEvent(event);
        this.logger.debug(`[Observability] Event exported [target=${target.name}] [type=${event.type}]`);
      } catch (error) {
        this.logger.error(`[Observability] Export error [target=${target.name}]`, error);
        // Don't rethrow - continue with other targets
      }
    });

    await Promise.allSettled(exportPromises);
  }

  // ============================================================================
  // Lifecycle Management
  // ============================================================================

  /**
   * Initialize Observability (called by Mastra during component registration)
   */
  init(): void {
    this.logger.debug(`[Observability] Initialization started [name=${this.name}]`);

    // Any initialization logic for the Observability system
    // This could include setting up queues, starting background processes, etc.

    this.logger.info(`[Observability] Initialized successfully [name=${this.name}]`);
  }

  /**
   * Flush all observability data: awaits in-flight handler promises, then
   * drains exporter and bridge SDK-internal buffers.
   *
   * Delegates to ObservabilityBus.flush() which owns the two-phase logic.
   *
   * This is critical for durable execution engines (e.g., Inngest) where
   * the process may be interrupted after a step completes. Calling flush()
   * outside the durable step ensures all span data reaches external systems.
   */
  async flush(): Promise<void> {
    this.logger.debug(`[Observability] Flush started [name=${this.name}]`);
    await this.observabilityBus.flush();
    this.logger.debug(`[Observability] Flush completed [name=${this.name}]`);
  }

  /**
   * Shutdown Observability and clean up resources
   */
  async shutdown(): Promise<void> {
    this.logger.debug(`[Observability] Shutdown started [name=${this.name}]`);

    // Phase 1: Shutdown the ObservabilityBus first (flushes remaining events, clears subscribers)
    await this.observabilityBus.shutdown();

    // Phase 2: Shutdown exporters, processors, and bridge after bus has flushed. An exporter can
    // report drops while it shuts down, so the handlers of those reports get and flush them first.
    const handlers = [...this.exporters, ...(this.config.bridge ? [this.config.bridge] : [])];
    const dropHandlers = handlers.filter(h => h.onDroppedEvent);
    const others = [...handlers.filter(h => !h.onDroppedEvent), ...this.spanOutputProcessors];
    await this.settleShutdownSteps(others.map(c => c.shutdown()));
    await this.observabilityBus.drainPendingHandlers();
    await this.settleShutdownSteps(dropHandlers.map(h => h.flush()));
    await this.settleShutdownSteps(dropHandlers.map(h => h.shutdown()));
    await this.observabilityBus.drainPendingHandlers();

    this.logger.info(`[Observability] Shutdown completed [name=${this.name}]`);
  }

  private async settleShutdownSteps(steps: Promise<void>[]): Promise<void> {
    const results = await Promise.allSettled(steps);
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error(`[Observability] Component shutdown failed [name=${this.name}]:`, result.reason);
      }
    }
  }
}
