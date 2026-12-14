import type { Mastra } from '@mastra/core';
import {
  SpanType,
  TokenMetrics,
  type AnyExportedSpan,
  type AnySpan,
  type ExportedMetric,
  type InitExporterOptions,
  type MetricEvent,
  type ObservabilityExporter,
  type TracingContext,
  type TracingEvent,
} from '@mastra/core/observability';
import { MastraPlatformExporter, MastraStorageExporter, Observability } from '@mastra/observability';
import { PosthogExporter } from '@mastra/posthog';
import { supportAgentIds, supportSettings, supportWorkflowIds } from '../../configs/support-settings.ts';
import { featureFlags, isSupportRollout } from '../../configs/feature-flags.ts';
import { fallbackReasons, type FlagSnapshot } from './feature-flags/resolver.ts';
import { criticalAdmissionFor } from '../../configs/support-admission.ts';
import { criticalReasons, type CriticalAdmission } from './feature-flags/critical-control.ts';
import type { ProtectedAction } from './feature-flags/protected-actions.ts';

const serviceName = 'agent-feature-flags';
const releaseSpanName = 'support-release';
const supportSpanNames = new Set([
  releaseSpanName,
  ...Object.values(supportAgentIds).map(id => `agent run: '${id}'`),
  "workflow run: 'support-workflow'",
  "workflow run: 'support-workflow' (resumed)",
  "workflow step: 'respond-to-support-request'",
  ...Object.values(supportWorkflowIds).flatMap(id => [
    `workflow run: '${id}'`,
    `workflow run: '${id}' (resumed)`,
    `workflow step: '${id}-response'`,
  ]),
  "tool: 'document-analysis'",
  'support-protected-action',
]);
const flagFields = Object.entries(featureFlags).flatMap(([name, flag]) =>
  isSupportRollout(flag) ? [{ flag, prefix: `release_${name}` }] : [],
);
const dimensions: Record<string, readonly string[]> = {
  release_agent: Object.values(supportAgentIds),
  release_outcome: ['success', 'error', 'blocked', 'suspended'],
  release_effective_route: Object.values(supportAgentIds),
  release_boundary: ['entry', 'checkpoint'],
  release_workflow: Object.values(supportWorkflowIds),
  release_checkpoint: ['document-analysis', 'workflow-response'],
  release_action: ['completed', 'blocked'],
  release_critical_outcome: ['allowed', 'stopped', 'uncertain', 'skipped'],
  release_critical_reason: criticalReasons,
  release_critical_mode: ['remote', 'unsupported', 'skipped'],
};
for (const { flag, prefix } of flagFields) {
  dimensions[`${prefix}_value`] = flag.kind === 'variant' ? flag.variants : ['true', 'false'];
  dimensions[`${prefix}_source`] = ['provider', 'default'];
  dimensions[`${prefix}_fallback`] = ['none', ...fallbackReasons];
}
const models = new Set<string>(
  Object.values(supportSettings.models).flatMap(model => [model, model.split('/').slice(1).join('/')]),
);
const metricNames = new Set<string>([
  ...Object.values(TokenMetrics),
  'mastra_agent_duration_ms',
  'mastra_tool_duration_ms',
  'mastra_workflow_duration_ms',
  'mastra_model_duration_ms',
  'mastra_processor_duration_ms',
  'support_release_executions',
  'support_release_duration_ms',
  'support_release_critical_decisions',
  'support_release_critical_duration_ms',
  'support_protected_actions',
]);

function releaseDimensions(values: Record<string, unknown> = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([key, value]) => typeof value === 'string' && Object.hasOwn(dimensions, key) && dimensions[key].includes(value),
    ),
  ) as Record<string, string>;
}

const hexId = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && new RegExp(`^[a-f0-9]{1,${max}}$`, 'i').test(value) ? value : undefined;
const signalId = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
    ? value
    : undefined;
const numeric = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

function safeUsage(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const usage = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) {
    if (numeric(usage[key]) !== undefined) result[key] = usage[key];
  }
  for (const key of ['inputDetails', 'outputDetails']) {
    const details = usage[key];
    if (typeof details !== 'object' || details === null) continue;
    result[key] = Object.fromEntries(
      Object.entries(details).filter(
        ([name, count]) =>
          ['text', 'audio', 'image', 'reasoning', 'cacheRead', 'cacheWrite', 'cacheWrite5m', 'cacheWrite1h'].includes(
            name,
          ) && numeric(count) !== undefined,
      ),
    );
  }
  return result;
}

// Reconstruct records at every sink boundary. Never mutate live spans: native usage extraction
// must see the original model data. New SDK fields are excluded until deliberately allowed here.
function privateTrace(span: AnyExportedSpan): AnyExportedSpan {
  const attrs = (span.attributes ?? {}) as Record<string, unknown>;
  const attributes: Record<string, unknown> = {};
  if (typeof attrs.model === 'string' && models.has(attrs.model)) attributes.model = attrs.model;
  if (attrs.provider === 'openai') attributes.provider = 'openai';
  const usage = safeUsage(attrs.usage);
  if (usage) attributes.usage = usage;
  return {
    id: hexId(span.id, 16) ?? '',
    traceId: hexId(span.traceId, 32) ?? '',
    parentSpanId: hexId(span.parentSpanId, 16),
    type: span.type,
    name: supportSpanNames.has(span.name) ? span.name : span.type,
    startTime: new Date(span.startTime),
    endTime: span.endTime ? new Date(span.endTime) : undefined,
    isEvent: span.isEvent,
    isRootSpan: span.isRootSpan,
    nestedUnderParent: span.nestedUnderParent === true,
    inputPreview: '',
    outputPreview: '',
    errorPreview: '',
    attributes,
    metadata:
      span.type === SpanType.GENERIC && [releaseSpanName, 'support-protected-action'].includes(span.name)
        ? {
            ...releaseDimensions(span.metadata),
            ...(numeric(span.metadata?.release_critical_duration_ms) === undefined
              ? {}
              : {
                  release_critical_duration_ms: span.metadata!.release_critical_duration_ms,
                }),
          }
        : undefined,
    errorInfo: span.errorInfo ? { message: 'Execution failed.' } : undefined,
    serviceName,
  } as AnyExportedSpan;
}

function privateMetric(metric: ExportedMetric): ExportedMetric | undefined {
  if (!metricNames.has(metric.name) || numeric(metric.value) === undefined) return undefined;
  const labels = releaseDimensions(metric.labels);
  if (['ok', 'error'].includes(metric.labels.status ?? '')) labels.status = metric.labels.status!;
  if (metric.labels.usageIncomplete === 'true') labels.usageIncomplete = 'true';
  const cost = metric.costContext;
  return {
    metricId: signalId(metric.metricId) ?? crypto.randomUUID(),
    name: metric.name,
    value: metric.value,
    timestamp: new Date(metric.timestamp),
    traceId: hexId(metric.traceId, 32),
    spanId: hexId(metric.spanId, 16),
    usageId: signalId(metric.usageId),
    labels,
    correlationContext: { serviceName },
    costContext: cost
      ? {
          model: typeof cost.model === 'string' && models.has(cost.model) ? cost.model : undefined,
          provider: cost.provider === 'openai' ? 'openai' : undefined,
          estimatedCost: numeric(cost.estimatedCost),
          costUnit: cost.costUnit === 'USD' ? 'USD' : undefined,
        }
      : undefined,
  };
}

/** Each sink owns its filtered copies and failures. Raw logs, scores and feedback are not exported. */
class PrivateExporter implements ObservabilityExporter {
  readonly name: string;
  private readonly sink: ObservabilityExporter;
  private readonly signals: 'traces' | 'metrics';
  constructor(sink: ObservabilityExporter, signals: 'traces' | 'metrics') {
    this.name = sink.name;
    this.sink = sink;
    this.signals = signals;
  }
  async init(options: InitExporterOptions) {
    await this.attempt(() => this.sink.init?.(options));
  }
  async exportTracingEvent(event: TracingEvent) {
    if (this.signals === 'metrics') return;
    await this.attempt(() => {
      const exported = { type: event.type, exportedSpan: privateTrace(event.exportedSpan) };
      return this.sink.onTracingEvent ? this.sink.onTracingEvent(exported) : this.sink.exportTracingEvent(exported);
    });
  }
  async onMetricEvent(event: MetricEvent) {
    if (this.signals === 'traces') return;
    await this.attempt(() => {
      const metric = privateMetric(event.metric);
      return metric ? this.sink.onMetricEvent?.({ type: 'metric', metric }) : undefined;
    });
  }
  async flush() {
    await this.attempt(() => this.sink.flush());
  }
  async shutdown() {
    await this.attempt(() => this.sink.shutdown());
  }
  private async attempt(action: () => unknown) {
    try {
      await action();
    } catch {
      /* Telemetry cannot change support behavior. */
    }
  }
}

function optionalExporter(name: string, create: () => ObservabilityExporter): ObservabilityExporter[] {
  try {
    return [create()];
  } catch {
    console.warn(`${name} telemetry is disabled because its configuration is invalid.`);
    return [];
  }
}

/** Configures filtered trace exporters and the Mastra Platform metric exporter for the template. */
export function createReleaseObservability() {
  const postHogKey = process.env.POSTHOG_PROJECT_API_KEY?.trim();
  return new Observability({
    configs: {
      default: {
        serviceName,
        requestContextKeys: [],
        logging: { enabled: false },
        exporters: [
          new PrivateExporter(new MastraStorageExporter(), 'traces'),
          ...optionalExporter('Mastra Platform', () => new PrivateExporter(new MastraPlatformExporter(), 'metrics')),
          ...(postHogKey
            ? optionalExporter(
                'PostHog',
                () =>
                  new PrivateExporter(
                    new PosthogExporter({
                      apiKey: postHogKey,
                      host: process.env.POSTHOG_HOST?.trim() || undefined,
                      enablePrivacyMode: true,
                      defaultDistinctId: serviceName,
                    }),
                    'traces',
                  ),
              )
            : []),
        ],
      },
    },
  });
}

/** Starts a release span for the effective assignment. Call finish with the final generation outcome. */
export function startReleaseTelemetry(
  mastra: Mastra,
  snapshot: FlagSnapshot,
  agentId: string,
  parent?: TracingContext,
  workflowId?: string,
) {
  let span: AnySpan | undefined;
  const labels = releaseDimensions({ release_agent: agentId, release_workflow: workflowId });
  const critical = criticalAdmissionFor(snapshot);
  if (critical) {
    Object.assign(labels, {
      release_effective_route: agentId,
      release_boundary: critical.boundary,
      release_critical_outcome: critical.outcome,
      release_critical_reason: critical.reason,
      release_critical_mode: critical.mode,
    });
  }
  for (const { flag, prefix } of flagFields) {
    const decision = snapshot.decisions[flag.key];
    labels[`${prefix}_value`] = String(decision?.value ?? flag.defaultValue);
    labels[`${prefix}_source`] = decision?.source ?? 'default';
    labels[`${prefix}_fallback`] = decision?.source === 'provider' ? 'none' : (decision?.reason ?? 'missing');
  }
  try {
    const options = { name: releaseSpanName, type: SpanType.GENERIC, metadata: labels };
    span = parent?.currentSpan
      ? parent.currentSpan.createChildSpan(options)
      : mastra.observability.getDefaultInstance()?.startSpan(options);
  } catch {
    /* Instrumentation is best-effort. */
  }
  const started = performance.now();
  return {
    tracingContext: span ? { currentSpan: span } : parent,
    finish(outcome: 'success' | 'error' | 'blocked' | 'suspended') {
      if (!span) return;
      const dimensions = { ...labels, release_outcome: outcome };
      try {
        try {
          const metrics = span.observabilityInstance.getMetricsContext?.(span);
          if (outcome !== 'suspended') {
            metrics?.emit('support_release_executions', 1, dimensions);
            metrics?.emit('support_release_duration_ms', performance.now() - started, dimensions);
          }
          if (critical) {
            metrics?.emit('support_release_critical_decisions', 1, dimensions);
            metrics?.emit('support_release_critical_duration_ms', critical.durationMs, dimensions);
          }
        } finally {
          span.end({
            metadata: {
              ...dimensions,
              ...(critical ? { release_critical_duration_ms: critical.durationMs } : {}),
            },
          });
        }
      } catch {
        /* Export failure must leave the selected response intact. */
      }
    },
  };
}

/** Records the critical decision and action boundary in release telemetry. */
export function recordProtectedAction(
  mastra: Pick<Mastra, 'observability'> | undefined,
  admission: CriticalAdmission,
  checkpoint: ProtectedAction,
  workflowId?: string,
  parent?: TracingContext,
) {
  const labels = releaseDimensions({
    release_boundary: 'checkpoint',
    release_checkpoint: checkpoint,
    release_workflow: workflowId,
    release_action: admission.outcome === 'allowed' || admission.outcome === 'skipped' ? 'completed' : 'blocked',
    release_critical_outcome: admission.outcome,
    release_critical_reason: admission.reason,
    release_critical_mode: admission.mode,
  });
  try {
    const options = { name: 'support-protected-action', type: SpanType.GENERIC, metadata: labels };
    const span = parent?.currentSpan
      ? parent.currentSpan.createChildSpan(options)
      : mastra?.observability.getDefaultInstance()?.startSpan(options);
    if (!span) return;
    try {
      const metrics = span.observabilityInstance.getMetricsContext?.(span);
      metrics?.emit('support_protected_actions', 1, labels);
      metrics?.emit('support_release_critical_duration_ms', admission.durationMs, labels);
    } finally {
      span.end({ metadata: { ...labels, release_critical_duration_ms: admission.durationMs } });
    }
  } catch {
    /* Protected operations must not depend on telemetry. */
  }
}
