/**
 * OpenTelemetry Bridge for Mastra Observability
 *
 * This bridge enables bidirectional integration with OpenTelemetry infrastructure:
 * 1. Reads OTEL trace context from active spans (via AsyncLocalStorage)
 * 2. Creates real OTEL spans when Mastra spans are created
 * 3. Maintains span context for proper parent-child relationships
 * 4. Allows OTEL-instrumented code (DB, HTTP clients) in tools/workflows to have correct parents
 *
 * This creates complete distributed traces where Mastra spans are properly
 * nested within OTEL spans from auto-instrumentation, and any OTEL-instrumented
 * operations within Mastra spans maintain the correct hierarchy.
 */

import type {
  ObservabilityBridge,
  TracingEvent,
  LogEvent,
  CreateSpanOptions,
  SpanIds,
  InitExporterOptions,
  SpanLink,
} from '@mastra/core/observability';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import { BaseExporter, getExternalParentId } from '@mastra/observability';
import type { BaseExporterConfig } from '@mastra/observability';
import { SpanConverter, convertLog, getSpanKind } from '@mastra/otel-exporter';
import * as otelApi from '@opentelemetry/api';
import { trace as otelTrace, context as otelContext, isSpanContextValid, TraceFlags } from '@opentelemetry/api';
import type { Span as OtelSpan, Context as OtelContext, Link, TracerProvider, Tracer } from '@opentelemetry/api';
import { logs as otelLogs } from '@opentelemetry/api-logs';
import type { Logger as OtelLogger, LoggerProvider } from '@opentelemetry/api-logs';

function linkKey(link: { traceId: string; spanId: string }): string {
  return `${link.traceId}:${link.spanId}`;
}

/** OpenTelemetry links for Mastra span links, skipping any whose IDs are not valid OpenTelemetry IDs. */
function toOtelLinks(links: SpanLink[]): Link[] {
  return links
    .map(link => ({ traceId: link.traceId, spanId: link.spanId, traceFlags: TraceFlags.SAMPLED, isRemote: true }))
    .filter(context => isSpanContextValid(context))
    .map(context => ({ context }));
}

/** The span a scorer run scored, which core records in the scorer run's metadata. */
function scoredSpanLink(metadata: Record<string, any> | undefined): SpanLink[] {
  const { targetTraceId: traceId, targetSpanId: spanId } = metadata ?? {};
  return typeof traceId === 'string' && typeof spanId === 'string' ? [{ traceId, spanId }] : [];
}

type LogsApi = { getLoggerProvider(): LoggerProvider };

/**
 * The global logs registries an app can register its LoggerProvider with.
 *
 * OpenTelemetry JS SDK 3 registers through `logs` from `@opentelemetry/api`
 * (1.10 and later). SDK 2 registers through `logs` from `@opentelemetry/api-logs`.
 * The two registries do not see each other, so the bridge has to look at both.
 *
 * `logs` is read off the namespace because `@opentelemetry/api` below 1.10 does
 * not export it, and a named import would fail to link there.
 */
function globalLogsApis(): LogsApi[] {
  const coreLogs = (otelApi as { logs?: LogsApi }).logs;
  return coreLogs ? [coreLogs, otelLogs] : [otelLogs];
}

/** With no provider registered, both logs APIs return their own proxy, which drops every record. */
function isUnregisteredProxy(provider: LoggerProvider): boolean {
  return typeof (provider as { _setDelegate?: unknown })._setDelegate === 'function';
}

/**
 * The LoggerProvider the app registered globally, from whichever registry holds one.
 * `registered` is false when neither does, and `provider` is then a no-op proxy.
 */
function getGlobalLoggerProvider(): { provider: LoggerProvider; registered: boolean } {
  const apis = globalLogsApis();
  for (const api of apis) {
    const provider = api.getLoggerProvider();
    if (!isUnregisteredProxy(provider)) return { provider, registered: true };
  }
  return { provider: apis[0]!.getLoggerProvider(), registered: false };
}

const SETUP_DOCS_URL = 'https://mastra.ai/reference/observability/tracing/bridges/otel#setup-requirements';

export type OtelBridgeConfig = BaseExporterConfig & {
  tracerProvider?: TracerProvider;
  loggerProvider?: LoggerProvider;
};

/**
 * OpenTelemetry Bridge implementation
 *
 * Creates real OTEL spans when Mastra spans are created, maintaining proper
 * context propagation for nested instrumentation.
 *
 * @example
 * ```typescript
 * import { OtelBridge } from '@mastra/otel-bridge';
 * import { Mastra } from '@mastra/core';
 *
 * const mastra = new Mastra({
 *   agents: { myAgent },
 *   observability: {
 *     configs: {
 *       default: {
 *         serviceName: 'my-service',
 *         bridge: new OtelBridge(),
 *       }
 *     }
 *   }
 * });
 * ```
 */
export class OtelBridge extends BaseExporter implements ObservabilityBridge {
  name = 'otel';
  private tracerProvider: TracerProvider;
  /** The provider passed in config, or the global one the current `otelLogger` came from. */
  private loggerProvider: LoggerProvider;
  private otelTracer: Tracer;
  private otelLogger: OtelLogger;
  /** Live OTEL spans by span ID, with the keys of the links they were started with. */
  private otelSpanMap = new Map<string, { otelSpan: OtelSpan; otelContext: OtelContext; startLinks?: Set<string> }>();
  private spanConverter?: SpanConverter;
  private hasCustomTracerProvider: boolean;
  private hasCustomLoggerProvider: boolean;
  private warnedNoTracerProvider = false;
  private notedNoLoggerProvider = false;

  constructor(config: OtelBridgeConfig = {}) {
    super(config);
    this.hasCustomTracerProvider = config.tracerProvider !== undefined;
    this.hasCustomLoggerProvider = config.loggerProvider !== undefined;
    this.tracerProvider = config.tracerProvider ?? otelTrace.getTracerProvider();
    this.otelTracer = this.tracerProvider.getTracer('@mastra/otel-bridge', '1.0.0');
    this.loggerProvider = config.loggerProvider ?? getGlobalLoggerProvider().provider;
    this.otelLogger = this.loggerProvider.getLogger('@mastra/otel-bridge', '1.0.0');
  }

  /**
   * The logger to emit through.
   *
   * Without a `loggerProvider` in config, the global provider is looked up on
   * every call: the OTEL SDK is often registered after the bridge is constructed,
   * and which registry it lands in depends on the SDK line the app is on.
   */
  private resolveLogger(): OtelLogger {
    if (this.hasCustomLoggerProvider) return this.otelLogger;

    const { provider, registered } = getGlobalLoggerProvider();
    if (provider !== this.loggerProvider) {
      this.loggerProvider = provider;
      this.otelLogger = provider.getLogger('@mastra/otel-bridge', '1.0.0');
    }
    if (!registered && !this.notedNoLoggerProvider) {
      this.notedNoLoggerProvider = true;
      this.logger.debug(
        '[OtelBridge] No OpenTelemetry logger provider is registered globally, so Mastra logs will not be ' +
          'exported through OpenTelemetry. Register one (for example with `logRecordProcessors` on `NodeSDK`, or ' +
          '`logs.setGlobalLoggerProvider(provider)`), or pass it directly with `new OtelBridge({ loggerProvider })`. ' +
          `See ${SETUP_DOCS_URL}`,
      );
    }
    return this.otelLogger;
  }

  /**
   * Handle Mastra tracing events
   *
   * Ships OTEL spans when Mastra spans end.
   * This maintains proper span hierarchy and allows OTEL-instrumented code within
   * Mastra spans to have correct parent-child relationships.
   * Note: OTEL spans are created when registerSpan is called when the span is first created.
   */
  protected async _exportTracingEvent(event: TracingEvent): Promise<void> {
    if (event.type === TracingEventType.SPAN_ENDED) {
      await this.handleSpanEnded(event);
    }
  }

  /**
   * Forward Mastra log events into the globally-registered OTEL LoggerProvider.
   *
   * If the user has not registered a LoggerProvider (e.g. via @opentelemetry/sdk-logs
   * or NodeSDK's logRecordProcessor option), the API returns a no-op logger and
   * emit() is a no-op — the bridge degrades gracefully, with one debug line.
   *
   * Trace correlation:
   * - If the log carries a spanId we have an OTEL span for, emit under that span's
   *   stored context so the log nests beneath it in the trace.
   * - Else if the log carries traceId+spanId, attach a SpanContext built from those
   *   IDs so backends still correlate by ID.
   * - Else emit under whatever context is currently active.
   */
  async onLogEvent(event: LogEvent): Promise<void> {
    if (this.isDisabled) return;

    try {
      const params = convertLog(event.log);

      const attributes = { ...params.attributes };
      if (params.traceId) attributes['mastra.traceId'] = params.traceId;
      if (params.spanId) attributes['mastra.spanId'] = params.spanId;

      const logContext = this.resolveLogContext(params.traceId, params.spanId);

      this.resolveLogger().emit({
        timestamp: params.timestamp,
        severityNumber: params.severityNumber,
        severityText: params.severityText,
        body: params.body,
        attributes,
        context: logContext,
      });
    } catch (error) {
      this.logger.error('[OtelBridge] Failed to emit log:', error);
    }
  }

  /**
   * Pick the OTEL Context to emit a log under so trace correlation is correct.
   */
  private resolveLogContext(traceId?: string, spanId?: string): OtelContext {
    // 1. Prefer the stored OTEL context for the originating Mastra span.
    if (spanId) {
      const entry = this.otelSpanMap.get(spanId);
      if (entry) return entry.otelContext;
    }

    // 2. Fall back to a context with a span context built from the raw IDs,
    //    but only when both IDs form a valid W3C span context. Injecting
    //    malformed IDs would surface as garbage trace links downstream.
    if (traceId && spanId) {
      const candidate = {
        traceId,
        spanId,
        traceFlags: TraceFlags.SAMPLED,
        isRemote: false,
      };
      if (isSpanContextValid(candidate)) {
        return otelTrace.setSpanContext(otelContext.active(), candidate);
      }
    }

    // 3. Fall through to whatever is currently active.
    return otelContext.active();
  }

  /**
   * Initialize with tracing configuration
   */
  init(options: InitExporterOptions) {
    this.spanConverter = new SpanConverter({
      packageName: '@mastra/otel-bridge',
      serviceName: options.config?.serviceName,
      format: 'GenAI_v1_41_0',
    });
  }

  /**
   * Create a span in the bridge's tracing system.
   * Called during Mastra span construction to get bridge-generated identifiers.
   *
   * @param options - Span creation options from Mastra
   * @returns Span identifiers (spanId, traceId, parentSpanId) from bridge, or undefined if creation fails
   */
  createSpan(options: CreateSpanOptions<SpanType>): SpanIds | undefined {
    try {
      // A scorer run with no Mastra parent is its own trace. A live scorer starts after the
      // scored run, still inside that run's async context, so the ambient context would put
      // it in the scored run's trace as a second root span. It links to the scored span instead.
      const startsOwnTrace = options.type === SpanType.SCORER_RUN && !options.parent;
      const links = [...(options.links ?? []), ...(startsOwnTrace ? scoredSpanLink(options.metadata) : [])];

      // Determine parent context
      let parentOtelContext = startsOwnTrace ? otelTrace.deleteSpan(otelContext.active()) : otelContext.active();
      let usedPersistedParent = false;

      // Get external parent ID (walks up chain to find non-internal parent)
      const externalParentId = getExternalParentId(options);
      // Look up external parent's OTEL span from map
      const parentEntry = externalParentId ? this.otelSpanMap.get(externalParentId) : undefined;
      if (parentEntry) {
        parentOtelContext = parentEntry.otelContext;
      } else {
        // The parent OTEL span is not alive here. A root restored from persisted state
        // (e.g. workflow suspend/resume) carries the original trace ID and parent span
        // ID; a child of a span rebuilt from a snapshot has a Mastra parent that
        // started in another process. Either way the parent ended or lives elsewhere,
        // so parent under a remote span context built from the known IDs so the span
        // continues the original trace instead of joining whatever context happens to
        // be active. Skip malformed IDs; injecting them would surface as garbage trace
        // links downstream.
        const persisted = externalParentId
          ? { traceId: options.parent!.traceId, spanId: externalParentId }
          : options.traceId && options.parentSpanId
            ? { traceId: options.traceId, spanId: options.parentSpanId }
            : undefined;
        if (persisted) {
          const candidate = { ...persisted, traceFlags: TraceFlags.SAMPLED, isRemote: true };
          if (isSpanContextValid(candidate)) {
            parentOtelContext = otelTrace.setSpanContext(parentOtelContext, candidate);
            usedPersistedParent = true;
          }
        }
      }

      // Create OTEL span with SpanKind (must be set at creation, immutable)
      const otelSpan = this.otelTracer.startSpan(
        options.name,
        {
          kind: getSpanKind(options.type),
          ...(options.startTime ? { startTime: options.startTime } : {}),
          ...(links.length ? { links: toOtelLinks(links) } : {}),
        },
        parentOtelContext,
      );

      // Create context with this span active
      const spanContext = otelTrace.setSpan(parentOtelContext, otelSpan);

      // Get OTEL span identifiers
      const otelSpanContext = otelSpan.spanContext();

      // If no OTEL SDK is registered, the global tracer is a no-op. With no
      // parent it returns a span with an invalid (all-zero) span context; with
      // a parent in the context (e.g. an outer span from another, unregistered
      // provider) it returns a span wrapping the parent's span context. Either
      // way, returning those IDs would collide across every Mastra span and
      // break downstream exporters. Bail out so DefaultSpan falls through to
      // its own ID generator. A real tracer always mints a fresh span ID, even
      // for spans its sampler drops.
      const parentOtelSpanContext = otelTrace.getSpanContext(parentOtelContext);
      if (
        !isSpanContextValid(otelSpanContext) ||
        (parentOtelSpanContext !== undefined && otelSpanContext.spanId === parentOtelSpanContext.spanId)
      ) {
        this.warnNoTracerProvider();
        // End the span we just started so its lifecycle stays clean on
        // providers that do track non-recording spans.
        otelSpan.end();
        return undefined;
      }

      const spanId = otelSpanContext.spanId;
      const traceId = otelSpanContext.traceId;

      // Store for later retrieval (for executeWithSpanContext and event handling)
      this.otelSpanMap.set(spanId, {
        otelSpan,
        otelContext: spanContext,
        ...(links.length ? { startLinks: new Set(links.map(linkKey)) } : {}),
      });

      // Get parentSpanId from parent context if available
      const parentSpan = otelTrace.getSpan(parentOtelContext);
      const parentSpanContext = parentSpan?.spanContext();
      const parentSpanId =
        parentSpanContext && isSpanContextValid(parentSpanContext) ? parentSpanContext.spanId : undefined;

      // Declare which kind of parent was used: a span this bridge created for
      // a Mastra span is part of the Mastra trace, while anything else in the
      // ambient OTEL context belongs to the external tracing system. A parent
      // restored from persisted state is a Mastra span in storage — it ended at
      // suspend (possibly in another process), so it is absent from the live map.
      const parentIsMastraSpan =
        parentSpanId !== undefined && (this.otelSpanMap.has(parentSpanId) || usedPersistedParent);

      this.logger.debug(
        `[OtelBridge.createSpan] Created span [spanId=${spanId}] [traceId=${traceId}] ` +
          `[parentSpanId=${parentSpanId}] [parentIsMastraSpan=${parentIsMastraSpan}] ` +
          `[type=${options.type}] [mapSize=${this.otelSpanMap.size}]`,
      );

      return {
        spanId,
        traceId,
        ...(parentIsMastraSpan ? { parentSpanId } : { externalParentSpanId: parentSpanId }),
      };
    } catch (error) {
      this.logger.error('[OtelBridge] Failed to create span:', error);
      return undefined;
    }
  }

  /**
   * Warn once per bridge that no tracer provider is producing spans. Checked
   * lazily on span creation rather than at startup, because the OTEL SDK is
   * often registered after the bridge is constructed.
   */
  private warnNoTracerProvider(): void {
    if (this.warnedNoTracerProvider) return;
    this.warnedNoTracerProvider = true;

    const cause = this.hasCustomTracerProvider
      ? 'The tracerProvider passed to OtelBridge returned a no-op span'
      : 'No OpenTelemetry tracer provider is registered globally';

    this.logger.warn(
      `[OtelBridge] ${cause}, so Mastra spans will not be exported through OpenTelemetry. ` +
        'Register a tracer provider before running agents or workflows (for example, call `sdk.start()` on ' +
        '`NodeSDK` from `@opentelemetry/sdk-node`, or `trace.setGlobalTracerProvider(provider)`), ' +
        'or pass it directly with `new OtelBridge({ tracerProvider })`. ' +
        `See ${SETUP_DOCS_URL}`,
    );
  }

  /**
   * Handle SPAN_ENDED event
   *
   * Retrieves the OTEL span created at SPAN_STARTED, sets all final attributes,
   * events, and status, then ends the span. Cleans up the span map entry.
   */
  private async handleSpanEnded(event: TracingEvent): Promise<void> {
    try {
      const mastraSpan = event.exportedSpan;
      const entry = this.otelSpanMap.get(mastraSpan.id);

      if (!entry) {
        // Expected when no tracer provider is registered; warnNoTracerProvider()
        // already reported that once, so don't repeat it for every span.
        this.logger.debug(`[OtelBridge] No OTEL span found for Mastra span [id=${mastraSpan.id}].`);
        return;
      }

      // Remove from map immediately to prevent memory leak
      this.otelSpanMap.delete(mastraSpan.id);

      if (!this.spanConverter) {
        return;
      }

      const { otelSpan } = entry;

      this.logger.debug(`[OtelBridge] Ending OTEL span [mastraId=${mastraSpan.id}] [name=${mastraSpan.name}]`);

      // Use SpanConverter to get consistent span formatting with otel-exporter
      const readableSpan = await this.spanConverter!.convertSpan(mastraSpan);

      // Update span name to match the converter's formatting
      otelSpan.updateName(readableSpan.name);

      // Set all attributes from the converter (includes OTEL semantic conventions)
      for (const [key, value] of Object.entries(readableSpan.attributes)) {
        if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) {
          otelSpan.setAttribute(key, value);
        }
      }

      // Set status from the converter
      otelSpan.setStatus(readableSpan.status);

      // Links set after the span started, such as an MCP tool call's link to the
      // server span that handled it
      const lateLinks = readableSpan.links.filter(link => !entry.startLinks?.has(linkKey(link.context)));
      if (lateLinks.length > 0 && typeof otelSpan.addLinks === 'function') {
        otelSpan.addLinks(lateLinks);
      }

      // Add exception events if present
      for (const event of readableSpan.events) {
        if (event.name === 'exception' && event.attributes) {
          const error = new Error(event.attributes['exception.message'] as string);
          otelSpan.recordException(error);
        }
      }

      // End the span with the actual end time
      otelSpan.end(mastraSpan.endTime);

      this.logger.debug(
        `[OtelBridge] Completed OTEL span [mastraId=${mastraSpan.id}] [traceId=${otelSpan.spanContext().traceId}]`,
      );
    } catch (error) {
      this.logger.error('[OtelBridge] Failed to handle SPAN_ENDED:', error);
    }
  }

  /**
   * Release the OTEL span held for a Mastra span that ended without being exported.
   *
   * The OTEL span is deliberately not ended: ending it would hand it to the OTEL
   * span processors and export a span the user's filtering just removed. Dropping
   * the reference is enough, since span processors only queue spans on end.
   */
  releaseSpan(spanId: string): void {
    if (this.otelSpanMap.delete(spanId)) {
      this.logger.debug(
        `[OtelBridge.releaseSpan] Released unexported span [spanId=${spanId}] [mapSize=${this.otelSpanMap.size}]`,
      );
    }
  }

  /**
   * Execute a function (sync or async) within the OTEL context of a Mastra span.
   * Retrieves the stored OTEL context for the span and executes the function within it.
   *
   * This is the core implementation used by both executeInContext and executeInContextSync.
   *
   * @param spanId - The ID of the Mastra span to use as context
   * @param fn - The function to execute within the span context
   * @returns The result of the function execution
   */
  private executeWithSpanContext<T>(spanId: string, fn: () => T): T {
    const entry = this.otelSpanMap.get(spanId);

    this.logger.debug(
      `[OtelBridge.executeWithSpanContext] spanId=${spanId}, ` +
        `inMap=${!!entry}, ` +
        `storedOtelSpan=${entry?.otelSpan.spanContext().spanId || 'none'}`,
    );

    const spanContext = entry?.otelContext;
    if (spanContext) {
      return otelContext.with(spanContext, fn);
    }
    return fn();
  }

  /**
   * Execute an async function within the OTEL context of a Mastra span.
   *
   * @param spanId - The ID of the Mastra span to use as context
   * @param fn - The async function to execute within the span context
   * @returns The result of the function execution
   */
  executeInContext<T>(spanId: string, fn: () => Promise<T>): Promise<T> {
    return this.executeWithSpanContext(spanId, fn);
  }

  /**
   * Execute a synchronous function within the OTEL context of a Mastra span.
   *
   * @param spanId - The ID of the Mastra span to use as context
   * @param fn - The synchronous function to execute within the span context
   * @returns The result of the function execution
   */
  executeInContextSync<T>(spanId: string, fn: () => T): T {
    return this.executeWithSpanContext(spanId, fn);
  }

  /**
   * Force flush any buffered spans without shutting down the bridge.
   *
   * Attempts to flush the underlying OTEL tracer provider if it supports
   * the forceFlush operation. This is useful in serverless environments
   * where you need to ensure all spans are exported before the runtime
   * instance is terminated.
   */
  async flush(): Promise<void> {
    // Re-resolve the global providers on every flush: the OTEL SDK is often
    // registered after the bridge is constructed, and the logs API only returns
    // the real provider once one has been registered.
    const tracerProvider = this.hasCustomTracerProvider ? this.tracerProvider : otelTrace.getTracerProvider();
    const loggerProvider = this.hasCustomLoggerProvider ? this.loggerProvider : getGlobalLoggerProvider().provider;
    await this.flushProvider(tracerProvider, 'tracer');
    await this.flushProvider(loggerProvider, 'logger');
  }

  private async flushProvider(provider: unknown, label: 'tracer' | 'logger'): Promise<void> {
    try {
      // `trace.getTracerProvider()` returns the API's ProxyTracerProvider once a
      // global provider is registered (e.g. by `NodeSDK.start()`). The proxy has
      // no forceFlush of its own; the SDK provider behind it does.
      if (
        provider &&
        typeof provider === 'object' &&
        'getDelegate' in provider &&
        typeof (provider as { getDelegate: unknown }).getDelegate === 'function'
      ) {
        provider = (provider as { getDelegate: () => unknown }).getDelegate();
      }
      if (
        provider &&
        typeof provider === 'object' &&
        'forceFlush' in provider &&
        typeof (provider as { forceFlush: unknown }).forceFlush === 'function'
      ) {
        await (provider as { forceFlush: () => Promise<void> }).forceFlush();
        this.logger.debug(`[OtelBridge] Flushed ${label} provider`);
      } else {
        this.logger.debug(
          `[OtelBridge] ${label === 'tracer' ? 'Tracer' : 'Logger'} provider does not support forceFlush`,
        );
      }
    } catch (error) {
      this.logger.error(`[OtelBridge] Failed to flush ${label} provider:`, error);
    }
  }

  /**
   * Shutdown the bridge and clean up resources
   */
  async shutdown(): Promise<void> {
    // End any remaining spans first so the flush below exports them too
    for (const [spanId, { otelSpan }] of this.otelSpanMap.entries()) {
      this.logger.warn(`[OtelBridge] Force-ending span that was not properly closed [id=${spanId}]`);
      otelSpan.end();
    }
    this.otelSpanMap.clear();

    await this.flush();
    this.logger.info('[OtelBridge] Shutdown complete');
  }
}
