/**
 * Langfuse Exporter for Mastra Observability
 *
 * Sends observability data to Langfuse using the official @langfuse/otel span processor
 * and @langfuse/client for non-tracing features (scoring, prompt management, evaluations).
 *
 * @see https://langfuse.com/docs/observability/sdk/typescript/overview
 */

import { LangfuseClient } from '@langfuse/client';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import type {
  TracingEvent,
  AnyExportedSpan,
  InitExporterOptions,
  ModelGenerationAttributes,
  ScoreEvent,
} from '@mastra/core/observability';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import { BaseExporter } from '@mastra/observability';
import type { BaseExporterConfig } from '@mastra/observability';
import { SpanConverter } from '@mastra/otel-exporter';
import type { OtelExporterConfig } from '@mastra/otel-exporter';

const LOG_PREFIX = '[LangfuseExporter]';
const MASTRA_METADATA_PREFIX = 'mastra.metadata.';
/** Metadata keys mapped to dedicated Langfuse fields; never forwarded as trace metadata. */
const OM_CALLER_THREAD_ID = '__mastraObservationalMemoryCallerThreadId';
const DEDICATED_METADATA_KEYS = new Set([
  'userId',
  'sessionId',
  'threadId',
  'traceName',
  'version',
  'langfuse',
  OM_CALLER_THREAD_ID,
]);

export const LANGFUSE_DEFAULT_BASE_URL = 'https://cloud.langfuse.com';

export interface LangfuseExporterConfig extends BaseExporterConfig {
  /** Langfuse public key */
  publicKey?: string;
  /** Langfuse secret key */
  secretKey?: string;
  /** Langfuse host URL (defaults to https://cloud.langfuse.com) */
  baseUrl?: string;
  /** Additional headers sent with requests to Langfuse */
  additionalHeaders?: Record<string, string>;
  /** Enable realtime mode - flushes after each event for immediate visibility */
  realtime?: boolean;
  /** Maximum number of spans per OTEL export batch */
  flushAt?: number;
  /** Maximum time in seconds before pending spans are exported */
  flushInterval?: number;
  /** Langfuse environment tag for traces */
  environment?: string;
  /** Langfuse release tag for traces */
  release?: string;
  /** Override OpenTelemetry resource attributes, including service.version. */
  resourceAttributes?: OtelExporterConfig['resourceAttributes'];
}

export class LangfuseExporter extends BaseExporter {
  name = 'langfuse';
  #processor: LangfuseSpanProcessor | undefined;
  #client: LangfuseClient | undefined;
  #spanConverter: SpanConverter | undefined;
  #realtime: boolean;
  #environment: string | undefined;
  #release: string | undefined;
  #resourceAttributes: OtelExporterConfig['resourceAttributes'];

  constructor(config: LangfuseExporterConfig = {}) {
    super(config);

    const publicKey = config.publicKey ?? process.env.LANGFUSE_PUBLIC_KEY;
    const secretKey = config.secretKey ?? process.env.LANGFUSE_SECRET_KEY;
    const baseUrl = stripTrailingSlashes(config.baseUrl ?? process.env.LANGFUSE_BASE_URL ?? LANGFUSE_DEFAULT_BASE_URL);
    this.#realtime = config.realtime ?? false;
    this.#resourceAttributes = config.resourceAttributes;

    if (!publicKey || !secretKey) {
      const publicKeySource = config.publicKey
        ? 'from config'
        : process.env.LANGFUSE_PUBLIC_KEY
          ? 'from env'
          : 'missing';
      const secretKeySource = config.secretKey
        ? 'from config'
        : process.env.LANGFUSE_SECRET_KEY
          ? 'from env'
          : 'missing';
      this.setDisabled(
        `${LOG_PREFIX} Missing required credentials (publicKey: ${publicKeySource}, secretKey: ${secretKeySource}). ` +
          `Set LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY environment variables or pass them in config.`,
      );
      return;
    }

    this.#processor = new LangfuseSpanProcessor({
      publicKey,
      secretKey,
      baseUrl,
      additionalHeaders: config.additionalHeaders,
      environment: config.environment,
      release: config.release,
      exportMode: this.#realtime ? 'immediate' : 'batched',
      flushAt: config.flushAt,
      flushInterval: config.flushInterval,
      // Export all spans — the default filter only passes spans with gen_ai.* attributes
      // or known LLM instrumentation scopes, but Mastra spans use mastra.* attributes.
      shouldExportSpan: () => true,
    });

    this.#client = new LangfuseClient({
      publicKey,
      secretKey,
      baseUrl,
      additionalHeaders: config.additionalHeaders,
    });

    this.#environment = config.environment ?? process.env.LANGFUSE_TRACING_ENVIRONMENT;
    this.#release = config.release ?? process.env.LANGFUSE_RELEASE;
  }

  init(options: InitExporterOptions) {
    this.#spanConverter = new SpanConverter({
      packageName: '@mastra/langfuse',
      serviceName: options.config?.serviceName,
      config: { resourceAttributes: this.#resourceAttributes },
      format: 'GenAI_v1_41_0',
    });
  }

  protected async _exportTracingEvent(event: TracingEvent): Promise<void> {
    if (event.type !== TracingEventType.SPAN_ENDED) return;
    if (!this.#processor) return;

    await this.exportSpan(event.exportedSpan);
  }

  private async exportSpan(span: AnyExportedSpan): Promise<void> {
    if (!this.#spanConverter) {
      // Fallback if init() was not called (e.g., standalone usage without Mastra)
      this.#spanConverter = new SpanConverter({
        packageName: '@mastra/langfuse',
        serviceName: 'mastra-service',
        config: { resourceAttributes: this.#resourceAttributes },
        format: 'GenAI_v1_41_0',
      });
    }

    try {
      const otelSpan = await this.#spanConverter.convertSpan(span);

      // Map mastra.* attributes to langfuse.* namespace so that Langfuse's OTLP
      // endpoint reads them correctly. SpanConverter produces mastra.* attributes,
      // but Langfuse only reads langfuse.* attributes for prompt linking, TTFT, etc.
      // @see https://langfuse.com/integrations/native/opentelemetry#property-mapping
      mapMastraToLangfuseAttributes(otelSpan.attributes, span, this.#environment, this.#release);

      this.#processor!.onEnd(otelSpan);
    } catch (error) {
      this.logger.error(`${LOG_PREFIX} Failed to export span ${span.id}:`, error);
    }
  }

  /**
   * The LangfuseClient instance for advanced Langfuse features.
   * Use this for prompt management, evaluations, datasets, and direct API access.
   */
  get client(): LangfuseClient | undefined {
    return this.#client;
  }

  /**
   * Submit a score to Langfuse. Used by both the new `onScoreEvent` path and the
   * deprecated `addScoreToTrace` wrapper.
   */
  private submitScore(args: {
    id: string;
    traceId: string;
    spanId?: string;
    name: string;
    value: number;
    comment?: string;
    metadata?: Record<string, unknown>;
  }): void {
    if (!this.#client) return;

    const { id, traceId, spanId, name, value, comment, metadata } = args;
    try {
      this.#client.score.create({
        id,
        traceId,
        ...(spanId ? { observationId: spanId } : {}),
        name,
        value,
        ...(comment ? { comment } : {}),
        ...(metadata ? { metadata } : {}),
        ...(this.#environment ? { environment: this.#environment } : {}),
        dataType: 'NUMERIC' as const,
      });
    } catch (error) {
      this.logger.error(`${LOG_PREFIX} Error submitting score`, {
        error,
        traceId,
        spanId,
        name,
      });
    }
  }

  async onScoreEvent(event: ScoreEvent): Promise<void> {
    const { score } = event;
    if (!score.traceId) return;
    this.submitScore({
      id: score.scoreId,
      traceId: score.traceId,
      spanId: score.spanId,
      name: score.scorerName ?? score.scorerId,
      value: score.score,
      comment: score.reason,
      metadata: score.metadata,
    });
  }

  /**
   * @deprecated Use the observability score event pipeline (`mastra.observability.addScore`)
   * instead. This method is preserved for backwards compatibility and forwards to the same
   * underlying client call as `onScoreEvent`.
   */
  async addScoreToTrace({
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
  }): Promise<void> {
    this.submitScore({
      id: `${traceId}-${spanId || ''}-${scorerName}`,
      traceId,
      spanId,
      name: scorerName,
      value: score,
      comment: reason,
      metadata,
    });
  }

  async flush(): Promise<void> {
    await Promise.all([this.#processor?.forceFlush(), this.#client?.flush()]);
  }

  async shutdown(): Promise<void> {
    await Promise.all([this.#processor?.shutdown(), this.#client?.shutdown()]);
  }
}

/**
 * Maps Mastra-specific OTel attributes to the langfuse.* namespace that
 * Langfuse's OTLP endpoint reads for prompt linking, TTFT, and other features.
 *
 * SpanConverter produces attributes like mastra.metadata.*, mastra.completion_start_time, etc.
 * Langfuse's OTLP server only reads langfuse.observation.prompt.name, langfuse.observation.completion_start_time, etc.
 *
 * This function mutates the attributes object in place.
 * @see https://langfuse.com/integrations/native/opentelemetry#property-mapping
 */
/**
 * Serialize a root span's input/output for the trace-level attributes.
 * Returns undefined (attribute omitted) for absent values and for values that
 * cannot be JSON-serialized, so a bad payload never fails the span export.
 */
function serializeTraceIo(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function mapMastraToLangfuseAttributes(
  attributes: Record<string, any>,
  span: AnyExportedSpan,
  environment?: string,
  release?: string,
): void {
  // A run attached under an existing span (tracingOptions.nestUnderParent) does
  // not own the trace. Langfuse applies trace-level attributes from any span,
  // so none of its spans may write them: they would replace the outer run's.
  // The skipped values stay on the observation as mastra.metadata.*.
  const nested = span.nestedUnderParent === true;

  // Environment and release: set directly since onStart() is not called
  if (environment) {
    attributes['langfuse.environment'] = environment;
  }
  if (release) {
    attributes['langfuse.release'] = release;
  }

  // mastra.metadata.langfuse holds a user-supplied object with two kinds of keys:
  //   - the reserved `prompt` key, used for prompt linking,
  //   - the reserved `skills` key, used for skill tracing, and
  //   - arbitrary custom keys the user wants as top-level, filterable trace metadata.
  // Langfuse only allows filtering/grouping traces by top-level metadata
  // (langfuse.trace.metadata.*), so forward every other key there. These
  // attributes may be set on any span in the trace and land on the trace record.
  // @see https://langfuse.com/integrations/native/opentelemetry#property-mapping
  const langfuseMetadata = attributes['mastra.metadata.langfuse'];
  if (langfuseMetadata) {
    try {
      const parsed = typeof langfuseMetadata === 'string' ? JSON.parse(langfuseMetadata) : langfuseMetadata;
      if (parsed && typeof parsed === 'object') {
        // Prompt linking: mastra.metadata.langfuse.prompt → langfuse.observation.prompt.name / version
        if (parsed.prompt) {
          if (parsed.prompt.name !== undefined) {
            attributes['langfuse.observation.prompt.name'] = parsed.prompt.name;
          }
          if (parsed.prompt.version !== undefined) {
            attributes['langfuse.observation.prompt.version'] = parsed.prompt.version;
          }
        }

        // Skill tracing: mastra.metadata.langfuse.skills → langfuse.observation.skills_available
        // Only a list of `{ name }` objects counts as skills. Any other value stays a custom key.
        const hasSkills =
          Array.isArray(parsed.skills) && parsed.skills.every((skill: any) => typeof skill?.name === 'string');
        if (hasSkills) {
          attributes['langfuse.observation.skills_available'] = JSON.stringify(parsed.skills);
        }

        // Custom keys: mastra.metadata.langfuse.<key> → langfuse.trace.metadata.<key>
        // Reserved identity keys (agentId/agentName/workflowId/workflowName) are set
        // by the root-span block below, which runs after this loop and takes precedence.
        for (const [key, value] of Object.entries(parsed)) {
          if (nested || key === 'prompt' || (key === 'skills' && hasSkills) || value === null || value === undefined) {
            continue;
          }
          const traceKey = `langfuse.trace.metadata.${key}`;
          // Don't overwrite a trace.metadata key already mapped from another attribute.
          if (attributes[traceKey] === undefined) {
            // Langfuse maps langfuse.trace.metadata.* as string attributes, so
            // serialize non-strings with JSON. Langfuse Cloud restores numbers,
            // booleans, and objects to their original types on ingestion.
            attributes[traceKey] = typeof value === 'string' ? value : JSON.stringify(value);
          }
        }
      }
    } catch {
      // best effort — invalid JSON is silently ignored
    }
    if (!nested) {
      delete attributes['mastra.metadata.langfuse'];
    }
  }

  // TTFT: mastra.completion_start_time → langfuse.observation.completion_start_time
  if (attributes['mastra.completion_start_time']) {
    attributes['langfuse.observation.completion_start_time'] = attributes['mastra.completion_start_time'];
    delete attributes['mastra.completion_start_time'];
  }

  // Exact provider-reported cost takes precedence over Langfuse's model-price inference.
  // Estimated costs remain unexported so Langfuse can apply its own pricing model.
  const generationAttributes: ModelGenerationAttributes | undefined =
    span.type === SpanType.MODEL_GENERATION ? span.attributes : undefined;
  const costContext = generationAttributes?.costContext;
  if (
    costContext?.costMetadata?.source === 'provider_reported' &&
    costContext.costUnit === 'USD' &&
    typeof costContext.estimatedCost === 'number' &&
    Number.isFinite(costContext.estimatedCost) &&
    costContext.estimatedCost >= 0
  ) {
    attributes['langfuse.observation.cost_details'] = JSON.stringify({
      total: costContext.estimatedCost,
    });
  }

  // User ID: mastra.metadata.userId → user.id
  if (!nested && attributes['mastra.metadata.userId']) {
    attributes['user.id'] = attributes['mastra.metadata.userId'];
    delete attributes['mastra.metadata.userId'];
  }

  // OM keeps caller identity separate from its isolated execution thread. Read
  // the raw hint: conversion serializes malformed objects/arrays into strings.
  const omCallerThreadId = span.metadata?.[OM_CALLER_THREAD_ID];
  const sessionId =
    attributes['mastra.metadata.sessionId'] ??
    (typeof omCallerThreadId === 'string' && omCallerThreadId
      ? omCallerThreadId
      : attributes['mastra.metadata.threadId']);
  delete attributes[`${MASTRA_METADATA_PREFIX}${OM_CALLER_THREAD_ID}`];
  if (!nested && sessionId) {
    attributes['session.id'] = sessionId;
    delete attributes['mastra.metadata.sessionId'];
    delete attributes['mastra.metadata.threadId'];
  }

  // Tags: mastra.tags → langfuse.trace.tags
  if (attributes['mastra.tags']) {
    attributes['langfuse.trace.tags'] = attributes['mastra.tags'];
    delete attributes['mastra.tags'];
  }

  // Trace name: mastra.metadata.traceName → langfuse.trace.name
  if (!nested && attributes['mastra.metadata.traceName']) {
    attributes['langfuse.trace.name'] = attributes['mastra.metadata.traceName'];
    delete attributes['mastra.metadata.traceName'];
  }

  // Version: mastra.metadata.version → langfuse.version
  if (attributes['mastra.metadata.version']) {
    attributes['langfuse.version'] = attributes['mastra.metadata.version'];
    delete attributes['mastra.metadata.version'];
  }

  // Root-span trace identity: scope each Langfuse trace to the entity that
  // started it (agent or workflow). This makes the Langfuse trace name match
  // the agent/workflow id and exposes the same identity as trace metadata, so
  // users can scope Langfuse evaluators per agent via trace name or metadata
  // filters. User-provided traceName (set via mastra.metadata.traceName) takes
  // precedence and is preserved.
  if (span.isRootSpan && !nested) {
    // Trace input/output: mirror the root span's input/output onto the trace.
    // Without this, Langfuse traces have empty trace-level input/output (the
    // span data only reaches the root OBSERVATION), which breaks LLM-as-a-judge
    // evaluators mapped to Trace input/output and leaves the trace view without
    // the top-level request/response. Serialization failures (circular refs,
    // bigint) skip the attribute rather than failing the span export.
    // A resumed run (after a suspend such as tool-call approval) continues the
    // original trace: core marks it with parentSpanId === resumedFromSpanId.
    // Its input is the resume payload, not the user's message, and Langfuse
    // applies trace-level attributes from any span (last writer wins), so it
    // must not replace the trace input the original run already set. Its
    // output IS the turn's final reply, so trace output is still written.
    const resumedContinuation =
      span.parentSpanId !== undefined && span.parentSpanId === span.metadata?.resumedFromSpanId;
    const traceInput = resumedContinuation ? undefined : serializeTraceIo(span.input);
    if (traceInput !== undefined) {
      attributes['langfuse.trace.input'] = traceInput;
    }
    const traceOutput = serializeTraceIo(span.output);
    if (traceOutput !== undefined) {
      attributes['langfuse.trace.output'] = traceOutput;
    }
    if (span.type === SpanType.AGENT_RUN) {
      if (!attributes['langfuse.trace.name'] && (span.entityName || span.entityId)) {
        attributes['langfuse.trace.name'] = span.entityName ?? span.entityId;
      }
      if (span.entityId) {
        attributes['langfuse.trace.metadata.agentId'] = span.entityId;
      }
      if (span.entityName) {
        attributes['langfuse.trace.metadata.agentName'] = span.entityName;
      }
    } else if (span.type === SpanType.WORKFLOW_RUN) {
      if (!attributes['langfuse.trace.name'] && (span.entityName || span.entityId)) {
        attributes['langfuse.trace.name'] = span.entityName ?? span.entityId;
      }
      if (span.entityId) {
        attributes['langfuse.trace.metadata.workflowId'] = span.entityId;
      }
      if (span.entityName) {
        attributes['langfuse.trace.metadata.workflowName'] = span.entityName;
      }
    }

    // Root-span metadata: forward the remaining mastra.metadata.* keys (runId,
    // resourceId, user-supplied keys) to langfuse.trace.metadata.* so they are
    // filterable trace metadata; Langfuse nests unmapped attributes under
    // metadata.attributes. Dedicated keys, explicit metadata.langfuse.* values,
    // and the identity keys above take precedence. Root only: Langfuse applies
    // langfuse.trace.* from any span, so a child span could overwrite the trace.
    for (const [key, value] of Object.entries(attributes)) {
      if (!key.startsWith(MASTRA_METADATA_PREFIX)) {
        continue;
      }
      const metadataKey = key.slice(MASTRA_METADATA_PREFIX.length);
      if (DEDICATED_METADATA_KEYS.has(metadataKey) || value === null || value === undefined) {
        continue;
      }
      const traceKey = `langfuse.trace.metadata.${metadataKey}`;
      if (attributes[traceKey] !== undefined) {
        continue;
      }
      const serialized = serializeTraceIo(value);
      if (serialized !== undefined) {
        attributes[traceKey] = serialized;
      }
    }
  }

  // Observation metadata: map semantic attributes to langfuse.observation.metadata.*
  // so they become top-level filterable keys on each observation in Langfuse.
  // @see https://langfuse.com/integrations/native/opentelemetry#how-metadata-mapping-works
  if (attributes['gen_ai.agent.id']) {
    attributes['langfuse.observation.metadata.agentId'] = attributes['gen_ai.agent.id'];
  }
  if (attributes['gen_ai.agent.name']) {
    attributes['langfuse.observation.metadata.agentName'] = attributes['gen_ai.agent.name'];
  }
  if (attributes['mastra.span.type']) {
    attributes['langfuse.observation.metadata.spanType'] = attributes['mastra.span.type'];
  }
  if (attributes['gen_ai.operation.name']) {
    attributes['langfuse.observation.metadata.operationName'] = attributes['gen_ai.operation.name'];
  }

  // Span-type attributes (mastra.<span_type>.<snake_key>, e.g.
  // mastra.model_step.step_index) are promoted the same way, as camelCase keys,
  // so scalar span attributes are filterable in observation-level evaluator
  // rules without a per-key mapping. Input/output have their own mapping below.
  // Attributes whose raw value is an object or array (entryMetadata,
  // truthyIndexes, ...) are already JSON strings here and make no useful
  // filter, so they stay in the nested attributes only. Values are sent as strings.
  if (span.type) {
    const spanAttrPrefix = `mastra.${String(span.type).toLowerCase()}.`;
    const rawAttributes = (span.attributes ?? {}) as Record<string, unknown>;
    for (const [key, value] of Object.entries(attributes)) {
      if (!key.startsWith(spanAttrPrefix) || value === null || value === undefined) {
        continue;
      }
      const name = snakeToCamel(key.slice(spanAttrPrefix.length));
      if (name === 'input' || name === 'output') {
        continue;
      }
      const raw = rawAttributes[name];
      if (typeof raw === 'object' && raw !== null && !(raw instanceof Date)) {
        continue;
      }
      const metadataKey = `langfuse.observation.metadata.${name}`;
      if (attributes[metadataKey] === undefined) {
        attributes[metadataKey] = typeof value === 'string' ? value : JSON.stringify(value);
      }
    }
  }

  // Input/Output: mastra.*.input/output → langfuse.observation.input/output
  // For gen_ai spans, Langfuse reads gen_ai.input.messages natively.
  // For non-gen_ai spans, we map the first mastra.*.input/output we find.
  if (!attributes['gen_ai.input.messages'] && !attributes['gen_ai.tool.call.arguments']) {
    for (const key of Object.keys(attributes)) {
      if (key.startsWith('mastra.') && key.endsWith('.input')) {
        attributes['langfuse.observation.input'] = attributes[key];
        delete attributes[key];
        break;
      }
    }
  }
  if (!attributes['gen_ai.output.messages'] && !attributes['gen_ai.tool.call.result']) {
    for (const key of Object.keys(attributes)) {
      if (key.startsWith('mastra.') && key.endsWith('.output')) {
        attributes['langfuse.observation.output'] = attributes[key];
        delete attributes[key];
        break;
      }
    }
  }
}

function snakeToCamel(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/**
 * Remove trailing "/" characters procedurally. Avoids polynomial
 * backtracking that a greedy regex like `/\/+$/` can exhibit when the
 * input is attacker-controlled.
 */
function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* "/" */) {
    end--;
  }
  return end === s.length ? s : s.slice(0, end);
}
