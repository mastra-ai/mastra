/**
 * Base Exporter for Observability
 *
 * Provides common functionality shared by all observability exporters:
 * - Logger initialization with proper Mastra logger support
 * - Disabled state management
 * - Graceful shutdown lifecycle
 */

import { ConsoleLogger, LogLevel } from '@mastra/core/logger';
import type { IMastraLogger } from '@mastra/core/logger';
import { TracingEventType } from '@mastra/core/observability';
import type {
  TracingEvent,
  ObservabilityExporter,
  InitExporterOptions,
  CustomSpanFormatter,
  AnyExportedSpan,
  SpanFilteredEvent,
  SpanType,
} from '@mastra/core/observability';

/** How many spans an exporter remembers dropping, so children can re-parent past them. */
const MAX_DROPPED_SPANS = 10_000;

/** What an exporter remembers about a span its own filter dropped, so descendants re-parent past it. */
interface DroppedSpan {
  parentSpanId?: string;
  externalParentSpanId?: string;
}

/**
 * Base configuration that all exporters should support
 */
export interface BaseExporterConfig {
  /** Optional Mastra logger instance */
  logger?: IMastraLogger;
  /** Log level for the exporter (defaults to INFO) - accepts both enum and string */
  logLevel?: LogLevel | 'debug' | 'info' | 'warn' | 'error';
  /**
   * Custom span formatter function to transform exported spans before they are
   * processed by the exporter. This allows customization of how spans appear
   * in vendor-specific observability platforms.
   *
   * Use cases:
   * - Extract plain text from structured AI SDK messages for better readability
   * - Transform input/output format for specific vendor requirements
   * - Add or remove fields based on the target platform
   *
   * @example
   * ```typescript
   * const exporter = new BraintrustExporter({
   *   customSpanFormatter: (span) => {
   *     // Extract plain text user message for AGENT_RUN spans
   *     if (span.type === SpanType.AGENT_RUN && Array.isArray(span.input)) {
   *       const userMsg = span.input.find(m => m.role === 'user');
   *       return { ...span, input: userMsg?.content ?? span.input };
   *     }
   *     return span;
   *   },
   * });
   * ```
   */
  customSpanFormatter?: CustomSpanFormatter;

  /**
   * Span types this exporter leaves out, so one destination can be cheap while another
   * keeps the full trace.
   *
   * A span dropped here takes its whole subtree's original parentage with it: its children
   * are re-parented to the nearest ancestor this exporter kept, and a span whose whole chain
   * is dropped here starts the trace at that exporter. Span types the exporter drops an end
   * for after it stored the start are closed rather than left open.
   *
   * @example
   * ```typescript
   * const posthog = new PosthogExporter({
   *   excludeSpanTypes: [SpanType.MODEL_CHUNK],
   * });
   * ```
   */
  excludeSpanTypes?: SpanType[];

  /**
   * Called for every span this exporter would export, after the span has been
   * processed by the instance. Return false to leave that span out of this exporter only.
   *
   * Runs on every event of a span, not just its start, so a filter may use state it
   * tracks itself. A synchronous function: it runs on the export path, so keep it cheap.
   * A filter that throws keeps the span and logs the error.
   *
   * @example
   * ```typescript
   * const langfuse = new LangfuseExporter({
   *   spanFilter: span => span.type !== SpanType.MODEL_CHUNK,
   * });
   * ```
   */
  spanFilter?: (span: AnyExportedSpan) => boolean;
}

/**
 * Abstract base class for observability exporters
 *
 * Handles common concerns:
 * - Logger setup with proper Mastra logger
 * - Disabled state management
 * - Basic lifecycle methods
 *
 * @example
 * ```typescript
 * class MyExporter extends BaseExporter {
 *   name = 'my-exporter';
 *
 *   constructor(config: MyExporterConfig) {
 *     super(config);
 *
 *     if (!config.apiKey) {
 *       this.setDisabled('Missing API key');
 *       return;
 *     }
 *
 *     // Initialize exporter-specific logic
 *   }
 *
 *   async _exportEvent(event: TracingEvent): Promise<void> {
 *     // Export logic
 *   }
 * }
 * ```
 */
export abstract class BaseExporter implements ObservabilityExporter {
  /** Exporter name - must be implemented by subclasses */
  abstract name: string;

  /** Mastra logger instance */
  protected logger: IMastraLogger;

  /** Base configuration (accessible by subclasses) */
  protected readonly baseConfig: BaseExporterConfig;

  /** Whether this exporter is disabled */
  #disabled: boolean = false;

  /** Spans this exporter's own filter dropped, so their descendants re-parent past them */
  #droppedSpans = new Map<string, DroppedSpan>();

  /** Public getter for disabled state */
  get isDisabled(): boolean {
    return this.#disabled;
  }

  /**
   * Initialize the base exporter with logger
   */
  constructor(config: BaseExporterConfig = {}) {
    this.baseConfig = config;
    // Map string log level to LogLevel enum if needed
    const logLevel = this.resolveLogLevel(config.logLevel);
    // Use constructor name as fallback since this.name isn't set yet (subclass initializes it)
    this.logger = config.logger ?? new ConsoleLogger({ level: logLevel, name: this.constructor.name });
  }

  /**
   * Set the logger for the exporter (called by Mastra/ObservabilityInstance during initialization)
   */
  __setLogger(logger: IMastraLogger): void {
    this.logger = logger;
    // Use this.name here since it's guaranteed to be set by the subclass at this point
    this.logger.debug(`Logger updated for exporter [name=${this.name}]`);
  }

  /**
   * Convert string log level to LogLevel enum
   */
  private resolveLogLevel(logLevel?: LogLevel | 'debug' | 'info' | 'warn' | 'error'): LogLevel {
    if (!logLevel) {
      return LogLevel.INFO;
    }

    // If already a LogLevel enum, return as-is
    if (typeof logLevel === 'number') {
      return logLevel;
    }

    // Map string to enum
    const logLevelMap: Record<string, LogLevel> = {
      debug: LogLevel.DEBUG,
      info: LogLevel.INFO,
      warn: LogLevel.WARN,
      error: LogLevel.ERROR,
    };

    return logLevelMap[logLevel] ?? LogLevel.INFO;
  }

  /**
   * Mark the exporter as disabled and log a message
   *
   * @param reason - Reason why the exporter is disabled
   */
  protected setDisabled(reason: string, level: 'warn' | 'debug' = 'warn'): void {
    this.#disabled = true;
    this.logger[level](`${this.name} disabled: ${reason}`);
  }

  /**
   * Apply the customSpanFormatter if configured.
   * This is called automatically by exportTracingEvent before _exportTracingEvent.
   *
   * Supports both synchronous and asynchronous formatters. If the formatter
   * returns a Promise, it will be awaited.
   *
   * @param event - The incoming tracing event
   * @returns The (possibly modified) event to process
   */
  protected async applySpanFormatter(event: TracingEvent): Promise<TracingEvent> {
    if (this.baseConfig.customSpanFormatter) {
      try {
        const formattedSpan = await this.baseConfig.customSpanFormatter(event.exportedSpan);
        return {
          ...event,
          exportedSpan: formattedSpan,
        };
      } catch (error) {
        this.logger.error(`${this.name}: Error in customSpanFormatter`, {
          error,
          spanId: event.exportedSpan.id,
          traceId: event.exportedSpan.traceId,
        });
        // Fall through to return original event if formatter fails
      }
    }
    return event;
  }

  /**
   * Default onTracingEvent handler that delegates to exportTracingEvent.
   *
   * This provides backward compatibility: existing exporters that only implement
   * _exportTracingEvent will automatically receive tracing events routed through
   * the ObservabilityBus. Subclasses can override this if they need different
   * routing behavior for bus-delivered events.
   *
   * Handler presence on ObservabilityExporter = signal support.
   *
   * This is also where `excludeSpanTypes` and `spanFilter` are applied, before the event
   * reaches exportTracingEvent, so exporters that do their own bookkeeping there (LangSmith)
   * never see a span they drop.
   */
  onTracingEvent(event: TracingEvent): void | Promise<void> {
    const exported = this.filterSpanForExporter(event);
    if (!exported) return;
    return this.exportTracingEvent(exported);
  }

  /**
   * Apply this exporter's own span filtering, re-parenting a kept span past ancestors it dropped.
   *
   * @returns The event to export, or undefined when this exporter drops it.
   */
  protected filterSpanForExporter(event: TracingEvent): TracingEvent | undefined {
    if (!this.baseConfig.excludeSpanTypes?.length && !this.baseConfig.spanFilter) return event;

    const span = event.exportedSpan;
    // A span this exporter dropped keeps being dropped: its later events needn't re-run the filter.
    if (event.type !== TracingEventType.SPAN_STARTED && this.#droppedSpans.has(span.id)) {
      if (event.type === TracingEventType.SPAN_ENDED) this.#droppedSpans.delete(span.id);
      return undefined;
    }

    if (this.#isFilteredOut(span)) {
      if (event.type === TracingEventType.SPAN_STARTED) {
        // An event span is the whole span: it has no later events, so nothing re-parents past it.
        if (!span.isEvent) this.#rememberDropped(span);
      } else if (event.type === TracingEventType.SPAN_ENDED) {
        // Its start was exported here, so this exporter holds a span that is still open.
        void this.onSpanFilteredEvent({
          type: 'span_filtered',
          traceId: span.traceId,
          spanId: span.id,
          endTime: span.endTime ?? new Date(),
        });
      }
      return undefined;
    }

    if (event.type === TracingEventType.SPAN_ENDED) this.#droppedSpans.delete(span.id);
    return this.#reparent(event);
  }

  /**
   * A span's end was dropped after its start was exported: exporters that stored the start
   * close it here. The base exporter holds no spans, so it has nothing to close.
   *
   * @internal
   */
  onSpanFilteredEvent(_event: SpanFilteredEvent): void | Promise<void> {}

  /**
   * Export a tracing event
   *
   * This method checks if the exporter is disabled, applies the customSpanFormatter,
   * then calls _exportTracingEvent.
   * Subclasses should implement _exportTracingEvent instead of overriding this method.
   */
  async exportTracingEvent(event: TracingEvent): Promise<void> {
    if (this.isDisabled) {
      return;
    }
    const processedEvent = await this.applySpanFormatter(event);
    await this._exportTracingEvent(processedEvent);
  }

  /** Whether this exporter's own configuration leaves the span out. */
  #isFilteredOut(span: AnyExportedSpan): boolean {
    if (this.baseConfig.excludeSpanTypes?.includes(span.type)) return true;
    const spanFilter = this.baseConfig.spanFilter;
    if (!spanFilter) return false;
    try {
      return !spanFilter(span);
    } catch (error) {
      this.logger.error(`${this.name}: Error in spanFilter, exporting the span`, {
        error,
        spanId: span.id,
        traceId: span.traceId,
      });
      return false;
    }
  }

  /** Remember a dropped span's lineage, so its descendants re-parent past it. */
  #rememberDropped(span: AnyExportedSpan): void {
    this.#droppedSpans.set(span.id, {
      parentSpanId: span.parentSpanId,
      externalParentSpanId: span.externalParentSpanId,
    });
    // A run that never ends its spans would grow this forever; the oldest fall off first.
    for (const spanId of this.#droppedSpans.keys()) {
      if (this.#droppedSpans.size <= MAX_DROPPED_SPANS) break;
      this.#droppedSpans.delete(spanId);
    }
  }

  /**
   * Point a kept span at the nearest ancestor this exporter kept.
   *
   * A span whose whole Mastra chain was dropped here starts the trace at this exporter:
   * it becomes a root, and carries the external parent the topmost dropped ancestor had.
   * An ancestor this exporter never saw leaves the span's parentage as the instance set it.
   */
  #reparent(event: TracingEvent): TracingEvent {
    const span = event.exportedSpan;
    let parentSpanId = span.parentSpanId;
    let externalParentSpanId = span.externalParentSpanId;
    let droppedAncestor = false;
    while (parentSpanId) {
      const dropped = this.#droppedSpans.get(parentSpanId);
      if (!dropped) break;
      droppedAncestor = true;
      externalParentSpanId = dropped.externalParentSpanId ?? externalParentSpanId;
      parentSpanId = dropped.parentSpanId;
    }
    if (!droppedAncestor) return event;

    const reparented: Partial<AnyExportedSpan> = parentSpanId
      ? { parentSpanId }
      : { parentSpanId: undefined, isRootSpan: true, externalParentSpanId };
    return { ...event, exportedSpan: { ...span, ...reparented } };
  }

  /**
   * Export a tracing event - must be implemented by subclasses
   *
   * This method is called by exportTracingEvent after checking if the exporter is disabled.
   */
  protected abstract _exportTracingEvent(event: TracingEvent): Promise<void>;

  /**
   * Optional initialization hook called after Mastra is fully configured
   */
  init?(_options: InitExporterOptions): void;

  /**
   * Optional method to add scores to traces
   */
  addScoreToTrace?(_args: {
    traceId: string;
    spanId?: string;
    score: number;
    reason?: string;
    scorerName: string;
    metadata?: Record<string, any>;
  }): Promise<void>;

  /**
   * Force flush any buffered/queued spans without shutting down the exporter.
   *
   * This is useful in serverless environments where you need to ensure spans
   * are exported before the runtime instance is terminated, while keeping
   * the exporter active for future requests.
   *
   * Default implementation is a no-op. Override to add flush logic.
   */
  async flush(): Promise<void> {
    this.logger.debug(`${this.name} flush called (no-op in base class)`);
  }

  /**
   * Shutdown the exporter and clean up resources
   *
   * Default implementation just logs. Override to add custom cleanup.
   */
  async shutdown(): Promise<void> {
    this.logger.info(`${this.name} shutdown complete`);
  }
}
