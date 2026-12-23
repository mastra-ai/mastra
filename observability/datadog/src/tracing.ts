/**
 * Datadog LLM Observability Exporter for Mastra
 *
 * Exports Mastra observability data to Datadog's LLM Observability product.
 * Uses a completion-only pattern where spans are emitted on span_ended events.
 *
 * Key features:
 * - Maps Mastra span types to Datadog span kinds
 * - Normalizes AI SDK v4/v5 token usage formats
 * - Formats LLM inputs/outputs as message arrays
 * - Flattens metadata into searchable tags
 * - Supports both agent and agentless modes
 */

import type {
  TracingEvent,
  AnyExportedSpan,
  ModelGenerationAttributes,
  ModelInferenceAttributes,
  ScoreEvent,
  FeedbackEvent,
} from '@mastra/core/observability';
import { SpanType } from '@mastra/core/observability';
import { omitKeys } from '@mastra/core/utils';
import { BaseExporter } from '@mastra/observability';
import type { BaseExporterConfig } from '@mastra/observability';
import tracer from 'dd-trace';
import { isModelInferenceEnabled } from './features';
import { formatUsageMetrics } from './metrics';
import {
  ensureTracer,
  kindFor,
  toDate,
  formatInput,
  formatOutput,
  toDatadogLinks,
  toLlmObsTraceId,
  toLlmObsTraceIdTag,
  toFeedbackOptions,
  toDatadogSpanId,
  LLMOBS_TRACE_ID_TAG,
  LLMOBS_PARENT_ID_TAG,
} from './utils';
import type { DatadogSpanKind } from './utils';

/**
 * LLMObs span options passed to dd-trace's llmobs.trace().
 * Note: endTime is not included because dd-trace does not honor it in trace options.
 * Instead, we call ddSpan.finish(endTimeMs) explicitly inside the trace callback.
 */
interface LLMObsSpanOptions {
  kind: DatadogSpanKind;
  name: string;
  sessionId?: string;
  userId?: string;
  mlApp?: string;
  modelName?: string;
  modelProvider?: string;
  startTime?: Date;
  /** Links to spans in other traces, forwarded by llmobs.trace() to the APM span. */
  links?: { context: any }[];
  /** APM parent context, forwarded by llmobs.trace() to the APM span. */
  childOf?: unknown;
}

/**
 * Minimal per-trace context for user/session tagging.
 */
interface TraceContext {
  userId?: string;
  sessionId?: string;
}

type TraceState = {
  buffer: Map<string, AnyExportedSpan>;
  contexts: Map<string, { ddSpan: any; exported?: { traceId: string; spanId: string } }>;
  rootEnded: boolean;
  treeEmitted: boolean; // Whether the initial span tree has been emitted
  /** Spans that started in this process and have not ended. */
  open: Set<string>;
  /** Spans rebuilt from a snapshot that another process started, and emits. */
  remoteParents: Set<string>;
  createdAt: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
  maxLifetimeTimer?: ReturnType<typeof setTimeout>;
};

/**
 * Tree node representing a span and its children for recursive emission.
 */
interface SpanNode {
  span: AnyExportedSpan;
  children: SpanNode[];
}

/**
 * Maximum lifetime for a trace state entry (30 minutes).
 * This is a fallback cleanup mechanism for traces that never receive a root span
 * or have all spans marked as non-root, preventing unbounded memory growth.
 */
const MAX_TRACE_LIFETIME_MS = 30 * 60 * 1000;

/**
 * Regular cleanup interval for trace state entries (1 minute).
 */
const REGULAR_CLEANUP_INTERVAL_MS = 1 * 60 * 1000;

/**
 * Runs `emit` so dd-trace gives new spans the Mastra trace ID as their LLM
 * Observability trace ID. dd-trace reads it from the `_dd.p.llmobs_trace_id` tag
 * of the APM trace a span joins. Under a parent span the tag is set on the
 * parent's trace for the synchronous emit only, and an upstream value is kept.
 * Without a parent, `emit` gets a context that starts a trace with the tag.
 * `remoteParentId` is a Mastra span that another process emits: the context then
 * names it as the parent, in APM and in LLM Observability.
 */
function emitWithLlmObsTraceId(
  traceId: string,
  parent: any,
  emit: (childOf?: unknown) => void,
  remoteParentId?: string,
): void {
  const llmObsTraceId = toLlmObsTraceId(traceId);
  if (!llmObsTraceId) return emit();

  if (!parent) {
    // The `log` format does not depend on the propagation styles that the app
    // extracts. The Datadog agent drops a span whose 64-bit trace ID is 0.
    const apmTraceId = llmObsTraceId.replace(/0{16}$/, '0000000000000001');
    const parentSpanId = remoteParentId ? toDatadogSpanId(remoteParentId) : '0';
    const childOf: any = tracer.extract('log', { dd: { trace_id: apmTraceId, span_id: parentSpanId } });
    if (childOf) {
      // dd-trace discards a remote parent when DD_TRACE_PROPAGATION_BEHAVIOR_EXTRACT
      // is `restart` or `ignore`. This context is not from a remote service.
      childOf._isRemote = false;
      childOf._trace.tags[LLMOBS_TRACE_ID_TAG] = toLlmObsTraceIdTag(llmObsTraceId);
      if (remoteParentId) childOf._trace.tags[LLMOBS_PARENT_ID_TAG] = parentSpanId;
    }
    return emit(childOf ?? undefined);
  }

  const traceTags = parent.context?.()?._trace?.tags;
  if (!traceTags || traceTags[LLMOBS_TRACE_ID_TAG]) return emit();
  traceTags[LLMOBS_TRACE_ID_TAG] = toLlmObsTraceIdTag(llmObsTraceId);
  try {
    emit();
  } finally {
    delete traceTags[LLMOBS_TRACE_ID_TAG];
  }
}

/** Mastra span IDs that can be Datadog span IDs: 16 hex characters, not 0. */
const MASTRA_SPAN_ID = /^(?!0{16})[0-9a-f]{16}$/i;

/**
 * Gives a new dd-trace span the Mastra span ID, so a score that arrives after
 * the run can target the span by its Mastra IDs. dd-trace has no option to
 * choose a span ID, so the ID is written to the span context. The `log` format
 * builds the ID object.
 */
function useMastraSpanId(ddSpan: any, spanId: string): void {
  if (!MASTRA_SPAN_ID.test(spanId)) return;
  const context = ddSpan.context?.();
  const ddSpanId = (tracer.extract('log', { dd: { trace_id: '1', span_id: toDatadogSpanId(spanId) } }) as any)?._spanId;
  if (!context || !ddSpanId) return;
  const generatedSpanId = context.toSpanId();
  context._spanId = ddSpanId;
  // dd-trace saves the first LLM span ID of a trace in this tag. Datadog uses it
  // to join OpenTelemetry `gen_ai` spans to the LLM Observability trace.
  const traceTags = context._trace?.tags;
  if (traceTags?.llmobs_parent_id === generatedSpanId) traceTags.llmobs_parent_id = context.toSpanId();
}

/**
 * Configuration options for the Datadog LLM Observability exporter.
 */
export interface DatadogExporterConfig extends BaseExporterConfig {
  /**
   * Datadog API key. Required (agentless mode is the default).
   * Falls back to DD_API_KEY environment variable.
   */
  apiKey?: string;

  /**
   * ML application name for grouping traces.
   * Required - falls back to DD_LLMOBS_ML_APP environment variable.
   */
  mlApp?: string;

  /**
   * Datadog site (e.g., 'datadoghq.com', 'datadoghq.eu').
   * Falls back to DD_SITE environment variable, defaults to 'datadoghq.com'.
   */
  site?: string;

  /**
   * Service name for the application.
   * Falls back to mlApp if not specified.
   */
  service?: string;

  /**
   * Environment name (e.g., 'production', 'staging').
   * Falls back to DD_ENV environment variable.
   */
  env?: string;

  /**
   * Use agentless mode (direct HTTPS intake without local Datadog Agent).
   * Defaults to true for consistency with other Mastra exporters.
   * Set to false to use a local Datadog Agent instead.
   * Falls back to DD_LLMOBS_AGENTLESS_ENABLED environment variable.
   */
  agentless?: boolean;

  /**
   * Enable dd-trace automatic integrations.
   * Defaults to false to avoid unexpected instrumentation.
   */
  integrationsEnabled?: boolean;

  /**
   * How long `flush()` waits, in milliseconds, after handing data to dd-trace.
   * dd-trace sends LLM Observability spans and evaluations from a background
   * writer and offers no way to await that request, so the wait keeps a process
   * that exits right after `flush()` from cutting the send off. The wait only
   * happens when something was sent since the last flush. Set to 0 to disable.
   * Defaults to 2000.
   */
  flushGraceMs?: number;

  /**
   * Keys from the request context (set via `requestContextKeys` in the Mastra
   * Observability config) that should be promoted to flat Datadog LLM Observability
   * tags instead of being nested inside `annotations.metadata`.
   *
   * Flat tags are indexable and filterable in the Datadog LLM Observability UI,
   * which makes them suitable for multi-tenant filtering (e.g. tenantId, agentId).
   *
   * @example
   * ```typescript
   * new DatadogExporter({
   *   mlApp: 'my-app',
   *   requestContextKeys: ['tenantId', 'agentId'],
   * })
   * ```
   */
  requestContextKeys?: string[];
}

/**
 * Datadog LLM Observability Exporter for Mastra.
 *
 * Exports observability data to Datadog's LLM Observability product using
 * a completion-only pattern where spans are emitted on span_ended events.
 */
export class DatadogExporter extends BaseExporter {
  name = 'datadog';

  private config: Required<Pick<DatadogExporterConfig, 'mlApp' | 'site'>> & DatadogExporterConfig;
  private traceContext = new Map<string, TraceContext>();
  private traceState = new Map<string, TraceState>();
  private flushGraceMs: number;
  /** True when spans or evaluations were handed to dd-trace since the last flush() */
  private pendingSend = false;
  /** Grace wait in progress, shared by flush() calls that overlap it */
  private graceWait: Promise<void> | null = null;

  constructor(config: DatadogExporterConfig = {}) {
    super(config);
    this.flushGraceMs = config.flushGraceMs ?? 2000;

    // Resolve configuration from config object and environment variables
    const mlApp = config.mlApp ?? process.env.DD_LLMOBS_ML_APP;
    const apiKey = config.apiKey ?? process.env.DD_API_KEY;
    const site = config.site ?? process.env.DD_SITE ?? 'datadoghq.com';
    const env = config.env ?? process.env.DD_ENV;

    // Default to agentless mode (true) for consistency with other Mastra exporters
    // Only disable if explicitly set to false via config or env var
    const envAgentless = process.env.DD_LLMOBS_AGENTLESS_ENABLED?.toLowerCase();
    const agentless = config.agentless ?? !(envAgentless === 'false' || envAgentless === '0');

    // Validate required configuration
    if (!mlApp) {
      this.setDisabled(`Missing required mlApp. Set DD_LLMOBS_ML_APP environment variable or pass mlApp in config.`);
      this.config = config as any;
      return;
    }

    if (agentless && !apiKey) {
      this.setDisabled(
        `Missing required apiKey for agentless mode. Set DD_API_KEY environment variable or pass apiKey in config.`,
      );
      this.config = config as any;
      return;
    }

    this.config = { ...config, mlApp, site, apiKey, agentless, env };

    // Initialize tracer and enable LLM Observability
    ensureTracer({
      mlApp,
      site,
      apiKey,
      agentless,
      service: config.service,
      env,
      integrationsEnabled: config.integrationsEnabled,
    });

    this.logger.info('Datadog exporter initialized', { mlApp, site, agentless });
  }

  /**
   * Main entry point for tracing events from Mastra.
   */
  protected async _exportTracingEvent(event: TracingEvent): Promise<void> {
    if (this.isDisabled || !(tracer as any).llmobs) return;

    try {
      const span = event.exportedSpan;

      // Handle event spans (zero-duration spans) - buffer like regular spans for parent-first emission
      if (span.isEvent) {
        if (event.type === 'span_started') {
          this.captureTraceContext(span);
          this.enqueueSpan(span); // Route through buffer for proper parent context
        }
        return; // Skip span_updated and span_ended for events
      }

      // Handle regular spans based on event type
      switch (event.type) {
        case 'span_started':
          this.captureTraceContext(span);
          this.getOrCreateTraceState(span.traceId).open.add(span.id);
          break;

        case 'span_updated':
          // No-op: completion-only pattern ignores mid-span updates
          return;

        case 'span_ended':
          this.enqueueSpan(span);
          break;
      }
    } catch (error) {
      this.logger.error('Datadog exporter error', {
        error,
        eventType: event.type,
        spanId: event.exportedSpan?.id,
        spanName: event.exportedSpan?.name,
      });
    }
  }

  /**
   * A span rebuilt from a snapshot. When another process started it, that process emits it and
   * the root never ends here, so the spans that end under it are emitted with it as their parent.
   */
  onSpanRebuilt(span: AnyExportedSpan): void {
    if (this.isDisabled || !(tracer as any).llmobs || !MASTRA_SPAN_ID.test(span.id)) return;
    const state = this.getOrCreateTraceState(span.traceId);
    if (!state.open.has(span.id) && !state.buffer.has(span.id) && !state.contexts.has(span.id)) {
      state.remoteParents.add(span.id);
    }
    // Schedules the cleanup again, which getOrCreateTraceState cancelled.
    this.tryEmitReadySpans(span.traceId);
  }

  /**
   * Captures user/session context from root spans for tagging all spans in the trace.
   */
  private captureTraceContext(span: AnyExportedSpan): void {
    if (span.isRootSpan && !this.traceContext.has(span.traceId)) {
      this.traceContext.set(span.traceId, {
        userId: span.metadata?.userId,
        sessionId: span.metadata?.sessionId,
      });
    }
  }

  /**
   * Queue span until its parent context is available, then emit spans parent-first.
   */
  private enqueueSpan(span: AnyExportedSpan): void {
    const state = this.getOrCreateTraceState(span.traceId);
    if (span.isRootSpan) {
      state.rootEnded = true;
    }

    state.open.delete(span.id);
    state.buffer.set(span.id, span);
    this.tryEmitReadySpans(span.traceId);
  }

  /**
   * Sets native dd-trace error tags required by Datadog's Error Tracking UI.
   */
  private setErrorTags(ddSpan: any, errorInfo: NonNullable<AnyExportedSpan['errorInfo']>): void {
    ddSpan.setTag('error', true);
    ddSpan.setTag('error.message', errorInfo.message);
    ddSpan.setTag('error.type', errorInfo.name ?? errorInfo.category ?? 'Error');
    if (errorInfo.stack) {
      ddSpan.setTag('error.stack', errorInfo.stack);
    }
  }

  /**
   * Builds annotations object for llmobs.annotate().
   * Uses dd-trace's expected property names: inputData, outputData, metadata, tags, metrics.
   */
  private buildAnnotations(span: AnyExportedSpan): Record<string, any> {
    const annotations: Record<string, any> = {};

    // Format and add input (dd-trace expects 'inputData')
    if (span.input !== undefined) {
      annotations.inputData = formatInput(span.input, span.type);
    }

    // Format and add output (dd-trace expects 'outputData')
    if (span.output !== undefined) {
      annotations.outputData = formatOutput(span.output, span.type);
    }

    // Token usage metrics attach to the LLM-kind span only, to avoid
    // double-counting cost in Datadog. With the `model-inference-span` feature
    // that's MODEL_INFERENCE (the actual provider call); without it, MODEL_STEP
    // is still the API call.
    const usageSpanType = isModelInferenceEnabled() ? SpanType.MODEL_INFERENCE : SpanType.MODEL_STEP;
    if (span.type === usageSpanType) {
      const attrs = span.attributes as ModelInferenceAttributes | undefined;
      const metrics = formatUsageMetrics(attrs?.usage, attrs?.costContext);
      if (metrics) {
        annotations.metrics = metrics;
      }
    }

    // Forward span.attributes to metadata (minus known fields handled separately)
    // This ensures tool/workflow spans preserve custom attributes like other exporters.
    // `model`/`provider` are surfaced as native LLM Obs fields and `usage` as metrics;
    // everything else (including `parameters`, which carries model settings like
    // reasoning_effort/temperature) flows into metadata so it reaches Datadog.
    const knownFields = ['usage', 'model', 'provider'];
    const otherAttributes = omitKeys((span.attributes ?? {}) as Record<string, any>, knownFields);

    // Separate requestContextKeys from span.metadata AND span.attributes:
    // - Keys listed in this.config.requestContextKeys are promoted to flat LLM Obs tags,
    //   making them indexable and filterable in the Datadog UI (e.g. tenantId, agentId).
    // - All remaining keys stay nested in annotations.metadata as before.
    const contextKeySet = new Set(this.config.requestContextKeys ?? []);
    const flatContextTags: Record<string, any> = {};
    const remainingMetadata: Record<string, any> = {};

    for (const [key, value] of Object.entries(span.metadata ?? {})) {
      if (contextKeySet.has(key)) {
        flatContextTags[key] = value;
      } else {
        remainingMetadata[key] = value;
      }
    }

    // Also promote matching keys from span.attributes so requestContextKeys
    // are consistently elevated regardless of where the caller stored them.
    const remainingAttributes: Record<string, any> = {};
    for (const [key, value] of Object.entries(otherAttributes)) {
      if (contextKeySet.has(key)) {
        // Only promote if not already set from span.metadata (metadata wins)
        if (!(key in flatContextTags)) {
          flatContextTags[key] = value;
        }
      } else {
        remainingAttributes[key] = value;
      }
    }

    // Merge remaining span.metadata + span attributes into metadata
    // Error message goes into metadata (not tags) because tags get normalized/truncated
    // which mangles free-form error text (e.g. colons split into key/value, spaces become underscores)
    const combinedMetadata: Record<string, any> = {
      ...remainingMetadata,
      ...remainingAttributes,
    };
    if (span.errorInfo) {
      combinedMetadata['error.message'] = span.errorInfo.message;
    }
    if (Object.keys(combinedMetadata).length > 0) {
      annotations.metadata = combinedMetadata;
    }

    // Build tags from span.tags (user-provided string[] converted to object),
    // promoted requestContextKeys values (flat, indexable in Datadog), and error info.
    // Datadog annotation tags accept Record<string, any>, so we use proper types.
    // The native span error status is also set via ddSpan.setTag('error', true) in emitSpan()
    const tags: Record<string, any> = {
      // Promote requestContextKeys values to flat, searchable LLM Observability tags
      ...flatContextTags,
    };

    // Convert span.tags (string[]) to object format
    // Tags in "key:value" format (e.g. "instance_name:career-scout-api") are split into { key: "value" }
    // Tags without a colon (e.g. "production") are set as { tag: true } (preserving existing behavior)
    if (span.tags?.length) {
      for (const tag of span.tags) {
        const colonIndex = tag.indexOf(':');
        if (colonIndex > 0) {
          tags[tag.substring(0, colonIndex)] = tag.substring(colonIndex + 1);
        } else {
          tags[tag] = true;
        }
      }
    }

    // Add error status and structured error fields as tags (short, structured values that survive normalization)
    // The error message itself is in metadata above to avoid tag normalization/truncation
    if (span.errorInfo) {
      tags.error = true;
      if (span.errorInfo.id) {
        tags['error.id'] = span.errorInfo.id;
      }
      if (span.errorInfo.domain) {
        tags['error.domain'] = span.errorInfo.domain;
      }
      if (span.errorInfo.category) {
        tags['error.category'] = span.errorInfo.category;
      }
    }

    if (Object.keys(tags).length > 0) {
      annotations.tags = tags;
    }

    return annotations;
  }

  /**
   * Submit an eval score to Datadog LLM Observability for the matching ddSpan.
   *
   * Ordering constraint: the matching span must have already been emitted to dd-trace
   * (i.e. its `SPAN_ENDED` event must have been processed and the trace tree flushed).
   * On Mastra's normal scoring path this is always true — scorer hooks fire after the
   * scored entity completes, so the root span has ended by the time `onScoreEvent` runs.
   *
   * If a score arrives for a span of a trace that is still in `traceState` but not yet
   * emitted, the event is dropped and a warning is logged so the misuse is observable.
   * A score for a trace that is no longer in `traceState` (cleaned up, or emitted by
   * another process) targets the Datadog IDs made from its Mastra IDs, because emitted
   * spans use the Mastra trace and span IDs.
   */
  async onScoreEvent(event: ScoreEvent): Promise<void> {
    if (this.isDisabled || !(tracer as any).llmobs?.submitEvaluation) return;

    const { score } = event;
    if (!score.traceId || !score.spanId) {
      this.logger.warn('Datadog exporter: dropping score with no traceId/spanId', {
        scorerId: score.scorerId,
      });
      return;
    }

    const state = this.traceState.get(score.traceId);
    const lateTraceId = state ? undefined : toLlmObsTraceId(score.traceId);
    const exported =
      state?.contexts.get(score.spanId)?.exported ??
      (lateTraceId && MASTRA_SPAN_ID.test(score.spanId)
        ? { traceId: lateTraceId, spanId: toDatadogSpanId(score.spanId) }
        : undefined);
    if (!exported) {
      this.logger.warn(
        'Datadog exporter: dropping score for span that has not been emitted to dd-trace yet ' +
          '(span_ended must be processed before submitting a score for it)',
        {
          traceId: score.traceId,
          spanId: score.spanId,
          scorerId: score.scorerId,
        },
      );
      return;
    }

    try {
      this.pendingSend = true;
      tracer.llmobs.submitEvaluation(
        { traceId: exported.traceId, spanId: exported.spanId },
        {
          label: score.scorerName ?? score.scorerId,
          value: score.score,
          metricType: 'score',
          mlApp: this.config.mlApp,
          timestampMs: score.timestamp instanceof Date ? score.timestamp.getTime() : Date.now(),
          ...(score.reason ? { reasoning: score.reason } : {}),
          ...(score.metadata ? { metadata: score.metadata } : {}),
        },
      );
    } catch (err) {
      this.logger.error('Datadog exporter: Failed to submit evaluation', {
        error: err,
        traceId: score.traceId,
        spanId: score.spanId,
        scorerId: score.scorerId,
      });
    }
  }

  /** Submit feedback recorded with `addFeedback()` to Datadog LLM Observability. */
  async onFeedbackEvent(event: FeedbackEvent): Promise<void> {
    if (this.isDisabled || !(tracer as any).llmobs?.submitFeedback) return;

    const { feedback } = event;
    const traceId = feedback.traceId ? toLlmObsTraceId(feedback.traceId) : undefined;
    if (!traceId) {
      this.logger.debug('Datadog exporter: dropping feedback with no traceId', { feedbackId: feedback.feedbackId });
      return;
    }

    const span = feedback.spanId
      ? this.traceState.get(feedback.traceId!)?.contexts.get(feedback.spanId)?.exported
      : undefined;
    // Late feedback targets the span by its Mastra span ID, which is also its Datadog span ID.
    const target = span
      ? { span }
      : feedback.spanId && MASTRA_SPAN_ID.test(feedback.spanId)
        ? { spanId: toDatadogSpanId(feedback.spanId) }
        : { traceId };
    try {
      this.pendingSend = true;
      tracer.llmobs.submitFeedback({
        ...target,
        ...toFeedbackOptions(feedback, this.config.mlApp),
      });
    } catch (err) {
      this.logger.error('Datadog exporter: Failed to submit feedback', {
        error: err,
        traceId: feedback.traceId,
        feedbackId: feedback.feedbackId,
      });
    }
  }

  /**
   * Force flush any buffered spans without shutting down the exporter.
   * This is useful in serverless environments where you need to ensure spans
   * are exported before the runtime instance is terminated.
   */
  async flush(): Promise<void> {
    if (this.isDisabled || !(tracer as any).llmobs) return;

    // Flush any pending data to Datadog
    if (tracer.llmobs?.flush) {
      try {
        await tracer.llmobs.flush();
        this.logger.debug('Datadog llmobs flushed');
      } catch (e) {
        this.logger.error('Error flushing llmobs', { error: e });
      }
    }

    await this.waitForBackgroundSend();
  }

  /**
   * `llmobs.flush()` returns before the background writer's HTTP request
   * completes and dd-trace gives nothing to await, so wait a bounded time
   * instead. Starts one wait per batch of new data, so the repeated flushes
   * during shutdown don't stack. A flush that overlaps a running wait joins
   * it, so no caller resolves before the data it produced had its wait.
   */
  private async waitForBackgroundSend(): Promise<void> {
    if (!(this.flushGraceMs > 0) || !Number.isFinite(this.flushGraceMs)) return;
    if (this.pendingSend) {
      this.pendingSend = false;
      const wait: Promise<void> = new Promise<void>(resolve => setTimeout(resolve, this.flushGraceMs)).finally(() => {
        if (this.graceWait === wait) this.graceWait = null;
      });
      this.graceWait = wait;
    }
    await this.graceWait;
  }

  /**
   * Gracefully shuts down the exporter.
   */
  async shutdown(): Promise<void> {
    // Cancel all pending cleanup timers and clear state FIRST
    for (const [traceId, state] of this.traceState) {
      if (state.cleanupTimer) {
        clearTimeout(state.cleanupTimer);
      }
      if (state.maxLifetimeTimer) {
        clearTimeout(state.maxLifetimeTimer);
      }
      if (state.buffer.size > 0) {
        this.logger.warn('Shutdown with pending spans', {
          traceId,
          pendingCount: state.buffer.size,
          spanIds: Array.from(state.buffer.keys()),
        });
      }
    }
    this.traceState.clear();

    // Flush any pending data
    await this.flush();

    // Disable LLM Observability
    if (tracer.llmobs?.disable) {
      try {
        tracer.llmobs.disable();
      } catch (e) {
        this.logger.error('Error disabling llmobs', { error: e });
      }
    }

    // Clear local state
    this.traceContext.clear();

    await super.shutdown();
  }

  /**
   * Retrieve or initialize trace state for buffering and parent tracking.
   */
  private getOrCreateTraceState(traceId: string): TraceState {
    const existing = this.traceState.get(traceId);
    if (existing) {
      if (existing.cleanupTimer) {
        clearTimeout(existing.cleanupTimer);
        existing.cleanupTimer = undefined;
      }
      return existing;
    }

    const created: TraceState = {
      buffer: new Map<string, AnyExportedSpan>(),
      contexts: new Map<string, { ddSpan: any; exported?: { traceId: string; spanId: string } }>(),
      rootEnded: false,
      treeEmitted: false,
      open: new Set<string>(),
      remoteParents: new Set<string>(),
      createdAt: Date.now(),
      cleanupTimer: undefined,
      maxLifetimeTimer: undefined,
    };

    // Schedule fallback cleanup after max lifetime to prevent memory leaks
    // when traces never receive a root span or all spans are non-root
    const maxLifetimeTimer = setTimeout(() => {
      const state = this.traceState.get(traceId);
      if (state) {
        if (state.buffer.size > 0 || state.contexts.size > 0) {
          this.logger.warn('Discarding trace due to max lifetime exceeded', {
            traceId,
            bufferedSpans: state.buffer.size,
            emittedSpans: state.contexts.size,
            lifetimeMs: Date.now() - state.createdAt,
          });
        }
        if (state.cleanupTimer) {
          clearTimeout(state.cleanupTimer);
        }
        this.traceState.delete(traceId);
        this.traceContext.delete(traceId);
      }
    }, MAX_TRACE_LIFETIME_MS);
    // Prevent the timer from keeping the process alive
    (maxLifetimeTimer as any).unref?.();
    created.maxLifetimeTimer = maxLifetimeTimer;

    this.traceState.set(traceId, created);
    return created;
  }

  /**
   * Attempt to emit spans from the buffer.
   *
   * Two modes of operation:
   * 1. Initial tree emission: When root span ends and tree hasn't been emitted yet,
   *    build a tree from all buffered spans and emit recursively using nested
   *    llmobs.trace() calls. This ensures proper parent-child relationships in Datadog.
   * 2. Late-arriving spans: After the tree has been emitted, emit individual spans
   *    with their parent context for proper linking.
   */
  private tryEmitReadySpans(traceId: string): void {
    const state = this.traceState.get(traceId);
    if (!state) return;

    // If tree hasn't been emitted yet, wait for root and emit as tree
    if (!state.treeEmitted && state.rootEnded) {
      // Build tree and emit recursively
      const tree = this.buildSpanTree(state.buffer);
      if (tree) {
        emitWithLlmObsTraceId(traceId, tracer.scope().active(), childOf =>
          this.emitSpanTree(tree, state, undefined, childOf),
        );
      }

      // Clear the buffer and mark tree as emitted
      state.buffer.clear();
      state.treeEmitted = true;
    } else if (state.treeEmitted || state.remoteParents.size > 0) {
      // Tree already emitted - handle late-arriving spans (e.g. fire-and-forget
      // work like memory title generation that outlives the root span). Spans
      // under a parent that another process emits take the same path: their
      // root does not end here, so each chain is emitted when its local root ends.
      // dd-trace derives LLMObs parent linkage only from an enclosing
      // llmobs.trace() callback - scope().activate() does not link LLMObs
      // parents - so emitting these spans one at a time flattens every chain
      // into disconnected root spans. Emit each chain as a nested sub-tree
      // instead, once the chain's local root can be resolved.
      let emitted = true;
      while (emitted) {
        emitted = false;
        for (const span of state.buffer.values()) {
          // Will be emitted as part of the buffered parent's sub-tree
          if (span.parentSpanId && state.buffer.has(span.parentSpanId)) {
            continue;
          }

          const parentCtx = span.parentSpanId ? state.contexts.get(span.parentSpanId) : undefined;
          const remoteParentId =
            span.parentSpanId && state.remoteParents.has(span.parentSpanId) ? span.parentSpanId : undefined;
          if (span.parentSpanId && !parentCtx && !remoteParentId) {
            continue;
          }

          const subTree = this.takeSubTree(span, state.buffer);
          if (parentCtx) {
            // Activating the parent keeps APM trace continuity even though
            // LLMObs cannot re-parent onto an already-emitted span
            tracer
              .scope()
              .activate(parentCtx.ddSpan, () =>
                emitWithLlmObsTraceId(traceId, parentCtx.ddSpan, () => this.emitSpanTree(subTree, state)),
              );
          } else {
            emitWithLlmObsTraceId(
              traceId,
              remoteParentId ? undefined : tracer.scope().active(),
              childOf => this.emitSpanTree(subTree, state, undefined, childOf),
              remoteParentId,
            );
          }
          emitted = true;
          break;
        }
      }
    }

    // Schedule cleanup if root has ended and buffer is empty. A root that another
    // process holds does not end here: clean up when no span of the trace is open.
    const done = state.rootEnded || (state.remoteParents.size > 0 && state.open.size === 0);
    if (done && state.buffer.size === 0 && !state.cleanupTimer) {
      const timer = setTimeout(() => {
        const currentState = this.traceState.get(traceId);
        if (currentState) {
          if (currentState.buffer.size > 0) {
            this.logger.warn('Discarding orphaned spans during cleanup', {
              traceId,
              orphanedCount: currentState.buffer.size,
              spanIds: Array.from(currentState.buffer.keys()),
            });
          }
          // Clear the max lifetime timer since normal cleanup is handling this
          if (currentState.maxLifetimeTimer) {
            clearTimeout(currentState.maxLifetimeTimer);
          }
        }
        this.traceState.delete(traceId);
        this.traceContext.delete(traceId);
      }, REGULAR_CLEANUP_INTERVAL_MS);
      // Prevent the timer from keeping the process alive
      (timer as any).unref?.();
      state.cleanupTimer = timer;
    }
  }

  /**
   * Builds a tree structure from buffered spans based on parentSpanId relationships.
   * Returns the root node of the tree, or undefined if no root span is found.
   */
  private buildSpanTree(buffer: Map<string, AnyExportedSpan>): SpanNode | undefined {
    // Create nodes for all spans
    const nodes = new Map<string, SpanNode>();
    let rootNode: SpanNode | undefined;

    for (const span of buffer.values()) {
      nodes.set(span.id, { span, children: [] });
    }

    // Build parent-child relationships
    for (const node of nodes.values()) {
      if (node.span.isRootSpan) {
        rootNode = node;
      } else if (node.span.parentSpanId) {
        const parentNode = nodes.get(node.span.parentSpanId);
        if (parentNode) {
          parentNode.children.push(node);
        } else {
          // Orphaned span - parent not in buffer, treat as root-level
          // This shouldn't happen normally but handles edge cases
          this.logger.warn('Orphaned span detected during tree build', {
            spanId: node.span.id,
            parentSpanId: node.span.parentSpanId,
            traceId: node.span.traceId,
          });
        }
      }
    }

    // Sort children by start time for consistent ordering
    for (const node of nodes.values()) {
      node.children.sort((a, b) => {
        const aTime =
          a.span.startTime instanceof Date ? a.span.startTime.getTime() : new Date(a.span.startTime).getTime();
        const bTime =
          b.span.startTime instanceof Date ? b.span.startTime.getTime() : new Date(b.span.startTime).getTime();
        return aTime - bTime;
      });
    }

    return rootNode;
  }

  /**
   * Builds a sub-tree rooted at the given span from its buffered descendants,
   * removing every collected span from the buffer. Used for late-arriving span
   * chains emitted after the main tree.
   */
  private takeSubTree(rootSpan: AnyExportedSpan, buffer: Map<string, AnyExportedSpan>): SpanNode {
    buffer.delete(rootSpan.id);

    const children: SpanNode[] = [];
    for (const candidate of [...buffer.values()]) {
      if (candidate.parentSpanId === rootSpan.id) {
        children.push(this.takeSubTree(candidate, buffer));
      }
    }

    // Sort children by start time for consistent ordering
    children.sort((a, b) => {
      const aTime =
        a.span.startTime instanceof Date ? a.span.startTime.getTime() : new Date(a.span.startTime).getTime();
      const bTime =
        b.span.startTime instanceof Date ? b.span.startTime.getTime() : new Date(b.span.startTime).getTime();
      return aTime - bTime;
    });

    return { span: rootSpan, children };
  }

  /**
   * Builds LLMObs span options from a Mastra span.
   * Handles trace context, timestamps, and conditional model information for LLM spans.
   */
  private buildSpanOptions(
    span: AnyExportedSpan,
    inheritedModelAttrs?: { model?: string; provider?: string },
  ): { traceOptions: LLMObsSpanOptions; endTimeMs: number } {
    const traceCtx = this.traceContext.get(span.traceId) || {
      userId: span.metadata?.userId,
      sessionId: span.metadata?.sessionId,
    };

    const kind = kindFor(span.type);
    // MODEL_GENERATION carries model/provider; MODEL_STEP children inherit it from their parent.
    const ownAttrs = span.attributes as ModelGenerationAttributes | undefined;
    const attrs = {
      model: ownAttrs?.model ?? inheritedModelAttrs?.model,
      provider: ownAttrs?.provider ?? inheritedModelAttrs?.provider,
    };

    const startTime = toDate(span.startTime);
    const links = toDatadogLinks(span.links);
    // Event spans are point-in-time markers; use startTime for endTime if not set (zero duration)
    // Regular spans fall back to current time if endTime is not set
    const endTime = span.endTime ? toDate(span.endTime) : span.isEvent ? startTime : new Date();

    return {
      traceOptions: {
        kind,
        name: span.name,
        sessionId: traceCtx.sessionId,
        userId: traceCtx.userId,
        startTime,
        ...(kind === 'llm' && attrs?.model ? { modelName: attrs.model } : {}),
        ...(kind === 'llm' && attrs?.provider ? { modelProvider: attrs.provider } : {}),
        ...(links.length > 0 ? { links } : {}),
      },
      // endTime as milliseconds for ddSpan.finish() — dd-trace's llmobs.trace() does not
      // honor endTime in options, so we must call finish(ms) explicitly on the span.
      endTimeMs: endTime.getTime(),
    };
  }

  /**
   * Recursively emits a span tree using nested llmobs.trace() calls.
   * This ensures parent-child relationships are properly established in Datadog
   * because child spans are created while their parent span is active in scope.
   */
  private emitSpanTree(
    node: SpanNode,
    state: TraceState,
    inheritedModelAttrs?: { model?: string; provider?: string },
    childOf?: unknown,
  ): void {
    const span = node.span;
    const { traceOptions, endTimeMs } = this.buildSpanOptions(span, inheritedModelAttrs);
    if (childOf) traceOptions.childOf = childOf;

    // If this is a MODEL_GENERATION, propagate its model/provider to MODEL_STEP descendants
    // so the LLM-kind step spans in Datadog have a model name attached.
    const childInheritedModelAttrs =
      span.type === SpanType.MODEL_GENERATION
        ? {
            model: (span.attributes as ModelGenerationAttributes | undefined)?.model,
            provider: (span.attributes as ModelGenerationAttributes | undefined)?.provider,
          }
        : inheritedModelAttrs;

    // Use nested llmobs.trace() calls - children are emitted INSIDE the parent's callback
    // This ensures the Datadog SDK automatically establishes parent-child relationships
    this.pendingSend = true;
    tracer.llmobs.trace(traceOptions as any, (ddSpan: any) => {
      useMastraSpanId(ddSpan, span.id);

      // Annotate this span (must happen before finish — annotate throws on finished spans)
      const annotations = this.buildAnnotations(span);
      if (Object.keys(annotations).length > 0) {
        tracer.llmobs.annotate(ddSpan, annotations);
      }

      // Set native Datadog error tags for proper Error Tracking UI
      if (span.errorInfo) {
        this.setErrorTags(ddSpan, span.errorInfo);
      }

      // Store context for potential evaluation submissions
      const exported = tracer.llmobs.exportSpan ? tracer.llmobs.exportSpan(ddSpan) : undefined;
      state.contexts.set(span.id, { ddSpan, exported });

      // Recursively emit children INSIDE this span's callback
      // This is the key to establishing proper parent-child relationships
      for (const child of node.children) {
        this.emitSpanTree(child, state, childInheritedModelAttrs);
      }

      // Explicitly finish with the correct end time. dd-trace's llmobs.trace() does not
      // honor endTime in span options — it auto-finishes with Date.now() when the callback
      // returns. By calling finish() here first, the auto-finish becomes a no-op (dd-trace
      // skips finish if _duration is already set).
      if (typeof ddSpan.finish === 'function') {
        ddSpan.finish(endTimeMs);
      }
    });
  }
}
