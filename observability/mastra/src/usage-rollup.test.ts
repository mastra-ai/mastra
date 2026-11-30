/**
 * Tests for rolling up internal MODEL_GENERATION usage onto the closest
 * exported ancestor when internal-span filtering is active.
 *
 * The rollup serves two goals:
 *
 *   1. Trace UI visibility — the visible ancestor (e.g. PROCESSOR_RUN) gets
 *      an `internalUsage` attribute summing the tokens consumed by hidden
 *      descendant model calls so users can see processor cost without
 *      needing to enable `includeInternalSpans`.
 *
 *   2. Metric attribution — token / cost metrics still emit, but are
 *      attributed (via labels) to the visible ancestor span instead of
 *      vanishing along with the hidden MODEL_GENERATION.
 *
 *   3. Trace exporter pricing — each hidden model call is exported as one
 *      usage span (a MODEL_GENERATION span and a MODEL_INFERENCE span, with
 *      model, provider and usage, and no input or output), because trace
 *      exporters price model spans only.
 */

import { SpanType, SamplingStrategyType, InternalSpans } from '@mastra/core/observability';
import type {
  AnyExportedSpan,
  MetricEvent,
  ModelGenerationAttributes,
  ObservabilityExporter,
  ProcessorRunAttributes,
  TracingEvent,
} from '@mastra/core/observability';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DefaultObservabilityInstance } from './instances';
import { PricingRegistry } from './metrics/pricing-registry';

class CollectingExporter implements ObservabilityExporter {
  name = 'collector';
  tracingEvents: TracingEvent[] = [];
  metricEvents: MetricEvent[] = [];

  async onTracingEvent(event: TracingEvent): Promise<void> {
    this.tracingEvents.push(event);
  }
  async onMetricEvent(event: MetricEvent): Promise<void> {
    this.metricEvents.push(event);
  }

  endedSpans(): AnyExportedSpan[] {
    return this.tracingEvents.filter(e => e.type === 'span_ended').map(e => e.exportedSpan);
  }

  async shutdown(): Promise<void> {}
  async flush(): Promise<void> {}
}

describe('internal MODEL_GENERATION usage rollup', () => {
  let exporter: CollectingExporter;
  let tracing: DefaultObservabilityInstance;

  beforeEach(() => {
    exporter = new CollectingExporter();
    tracing = new DefaultObservabilityInstance({
      serviceName: 'usage-rollup-test',
      name: 'test-instance',
      sampling: { type: SamplingStrategyType.ALWAYS },
      exporters: [exporter],
    });
  });

  afterEach(async () => {
    await tracing.shutdown();
  });

  it('accumulates internal-model usage onto the closest exported ancestor', async () => {
    const processorSpan = tracing.startSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'input processor: moderation',
    });

    const hiddenAgent = processorSpan.createChildSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: content-moderator',
      tracingPolicy: { internal: InternalSpans.ALL },
    });

    const hiddenModel = hiddenAgent.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
      input: { messages: ['internal prompt'] },
      tracingPolicy: { internal: InternalSpans.ALL },
    });

    hiddenModel.end({
      output: { text: 'internal answer' },
      attributes: {
        provider: 'mock-provider',
        model: 'mock-model-id',
        usage: { inputTokens: 100, outputTokens: 25 },
      },
    });
    hiddenAgent.end();
    processorSpan.end();
    await tracing.flush();

    // The visible processor span carries an internalUsage summary.
    const ended = exporter.endedSpans();
    const exportedProcessor = ended.find(s => s.type === SpanType.PROCESSOR_RUN);
    expect(exportedProcessor).toBeDefined();
    const attrs = exportedProcessor!.attributes as ProcessorRunAttributes;
    expect(attrs.internalUsage).toEqual({ inputTokens: 100, outputTokens: 25 });

    // The hidden agent is not exported. The hidden model call is exported as
    // one usage span under the processor, without its input or output.
    expect(ended.some(s => s.type === SpanType.AGENT_RUN)).toBe(false);
    const modelSpans = ended.filter(s => s.type === SpanType.MODEL_GENERATION);
    expect(modelSpans).toHaveLength(1);
    expect(modelSpans[0]).toMatchObject({
      name: "llm: 'mock'",
      parentSpanId: processorSpan.id,
      startTime: hiddenModel.startTime,
      attributes: {
        provider: 'mock-provider',
        model: 'mock-model-id',
        usageOnly: true,
        usage: { inputTokens: 100, outputTokens: 25 },
      },
    });
    expect(modelSpans[0]!.input).toBeUndefined();
    expect(modelSpans[0]!.output).toBeUndefined();

    // OpenTelemetry-based exporters read usage from the MODEL_INFERENCE span of a model call.
    const inferenceSpans = ended.filter(s => s.type === SpanType.MODEL_INFERENCE);
    expect(inferenceSpans).toHaveLength(1);
    expect(inferenceSpans[0]).toMatchObject({
      parentSpanId: processorSpan.id,
      attributes: {
        provider: 'mock-provider',
        model: 'mock-model-id',
        usageOnly: true,
        usage: { inputTokens: 100, outputTokens: 25 },
      },
    });
    expect(inferenceSpans[0]!.input).toBeUndefined();
    expect(inferenceSpans[0]!.output).toBeUndefined();
  });

  it('sums usage across multiple hidden model calls onto a single ancestor', async () => {
    const processorSpan = tracing.startSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'input processor: structured-output',
    });
    const hiddenAgent = processorSpan.createChildSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: structurer',
      tracingPolicy: { internal: InternalSpans.ALL },
    });

    const m1 = hiddenAgent.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    m1.end({
      attributes: {
        provider: 'p',
        model: 'm',
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          inputDetails: { text: 10 },
          outputDetails: { text: 5 },
        },
      },
    });

    const m2 = hiddenAgent.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    m2.end({
      attributes: {
        provider: 'p',
        model: 'm',
        usage: {
          inputTokens: 30,
          outputTokens: 15,
          inputDetails: { text: 30 },
          outputDetails: { text: 12, reasoning: 3 },
        },
      },
    });

    hiddenAgent.end();
    processorSpan.end();
    await tracing.flush();

    const exportedProcessor = exporter.endedSpans().find(s => s.type === SpanType.PROCESSOR_RUN)!;
    const usage = (exportedProcessor.attributes as ProcessorRunAttributes).internalUsage;
    expect(usage).toEqual({
      inputTokens: 40,
      outputTokens: 20,
      inputDetails: { text: 40 },
      outputDetails: { text: 17, reasoning: 3 },
    });
  });

  it('gives each rolled-up hidden call its own usageId on the shared ancestor span', async () => {
    const processorSpan = tracing.startSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'input processor: structured-output',
    });
    const hiddenAgent = processorSpan.createChildSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: structurer',
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    for (const inputTokens of [10, 30]) {
      hiddenAgent
        .createChildSpan({
          type: SpanType.MODEL_GENERATION,
          name: "llm: 'mock'",
          tracingPolicy: { internal: InternalSpans.ALL },
        })
        .end({ attributes: { provider: 'p', model: 'm', usage: { inputTokens, outputTokens: 5 } } });
    }
    hiddenAgent.end();
    processorSpan.end();
    await tracing.flush();

    const tokenRows = exporter.metricEvents.filter(e => e.metric.name.endsWith('_tokens')).map(e => e.metric);
    expect(new Set(tokenRows.map(m => m.spanId))).toEqual(new Set([processorSpan.id]));
    const byUsage = new Map<string, number[]>();
    for (const m of tokenRows) {
      expect(m.usageId).toEqual(expect.any(String));
      if (m.name === 'mastra_model_total_input_tokens')
        byUsage.set(m.usageId!, [...(byUsage.get(m.usageId!) ?? []), m.value]);
    }
    expect([...byUsage.values()].sort()).toEqual([[10], [30]]);
    expect(new Set(tokenRows.map(m => m.usageId)).size).toBe(2);
  });

  it('walks past intermediate internal ancestors to reach an exported span', async () => {
    const visibleAgent = tracing.startSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: user-agent',
    });
    const hiddenWorkflow = visibleAgent.createChildSpan({
      type: SpanType.WORKFLOW_RUN,
      name: 'workflow: agentic-loop',
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    const hiddenInnerAgent = hiddenWorkflow.createChildSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: inner',
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    const hiddenModel = hiddenInnerAgent.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
      tracingPolicy: { internal: InternalSpans.ALL },
    });

    hiddenModel.end({
      attributes: { provider: 'p', model: 'm', usage: { inputTokens: 7, outputTokens: 3 } },
    });
    hiddenInnerAgent.end();
    hiddenWorkflow.end();
    visibleAgent.end();
    await tracing.flush();

    // Only the user-visible AGENT_RUN and the usage span of the hidden model call are
    // exported. The agent carries the rolled-up usage and parents the usage span.
    const ended = exporter.endedSpans();
    expect(ended.map(s => s.type).sort()).toEqual(
      [SpanType.AGENT_RUN, SpanType.MODEL_GENERATION, SpanType.MODEL_INFERENCE].sort(),
    );
    const exportedAgent = ended.find(s => s.type === SpanType.AGENT_RUN)!;
    const attrs = exportedAgent.attributes as { internalUsage?: { inputTokens?: number; outputTokens?: number } };
    expect(attrs.internalUsage).toEqual({ inputTokens: 7, outputTokens: 3 });
    expect(ended.find(s => s.type === SpanType.MODEL_GENERATION)!.parentSpanId).toBe(visibleAgent.id);
  });

  it('exports the usage spans under the agent when the processor span ended before the hidden call', async () => {
    const agentSpan = tracing.startSpan({ type: SpanType.AGENT_RUN, name: "agent run: 'weather'" });
    const processorSpan = agentSpan.createChildSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'output stream processor: Structured Output',
    });
    const hiddenModel = processorSpan.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    // In a run with tool calls, the processor span ends with the first model step and
    // the structuring call ends at the end of the stream.
    processorSpan.end();
    hiddenModel.end({ attributes: { provider: 'p', model: 'm', usage: { inputTokens: 100, outputTokens: 25 } } });
    agentSpan.end();
    await tracing.flush();

    const usageSpans = exporter.endedSpans().filter(s => (s.attributes as { usageOnly?: boolean }).usageOnly);
    expect(usageSpans.map(s => s.type).sort()).toEqual([SpanType.MODEL_GENERATION, SpanType.MODEL_INFERENCE].sort());
    expect(usageSpans.every(s => s.parentSpanId === agentSpan.id)).toBe(true);
  });

  it('exports the usage spans under an exported span when spanFilter drops the processor span', async () => {
    const filtered = new DefaultObservabilityInstance({
      serviceName: 'usage-rollup-test',
      name: 'filtered-instance',
      sampling: { type: SamplingStrategyType.ALWAYS },
      exporters: [exporter],
      spanFilter: span => span.type !== SpanType.PROCESSOR_RUN,
    });
    onTestFinished(() => filtered.shutdown());
    const agentSpan = filtered.startSpan({ type: SpanType.AGENT_RUN, name: "agent run: 'weather'" });
    const processorSpan = agentSpan.createChildSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'output stream processor: Structured Output',
    });
    const hiddenModel = processorSpan.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    hiddenModel.end({ attributes: { provider: 'p', model: 'm', usage: { inputTokens: 100, outputTokens: 25 } } });
    processorSpan.end();
    agentSpan.end();
    await filtered.flush();

    const exportedIds = new Set(exporter.endedSpans().map(s => s.id));
    const usageSpans = exporter.endedSpans().filter(s => (s.attributes as { usageOnly?: boolean }).usageOnly);
    expect(usageSpans).toHaveLength(2);
    expect(usageSpans.every(s => s.parentSpanId === agentSpan.id && exportedIds.has(s.parentSpanId))).toBe(true);
  });

  it.each([
    ['keeps only ended spans', (span: AnyExportedSpan) => span.endTime !== undefined],
    [
      'drops the start of the processor span',
      (span: AnyExportedSpan) => !(span.type === SpanType.PROCESSOR_RUN && !span.endTime),
    ],
    [
      'drops the end of the processor span',
      (span: AnyExportedSpan) => !(span.type === SpanType.PROCESSOR_RUN && span.endTime),
    ],
  ])('exports the usage spans under the agent with a spanFilter that %s', async (_, spanFilter) => {
    const filtered = new DefaultObservabilityInstance({
      serviceName: 'usage-rollup-test',
      name: 'filtered-instance',
      sampling: { type: SamplingStrategyType.ALWAYS },
      exporters: [exporter],
      spanFilter,
    });
    onTestFinished(() => filtered.shutdown());
    const agentSpan = filtered.startSpan({ type: SpanType.AGENT_RUN, name: 'agent' });
    const processorSpan = agentSpan.createChildSpan({ type: SpanType.PROCESSOR_RUN, name: 'processor' });
    processorSpan
      .createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: "llm: 'mock'",
        tracingPolicy: { internal: InternalSpans.ALL },
      })
      .end({ attributes: { provider: 'p', model: 'm', usage: { inputTokens: 100, outputTokens: 25 } } });
    processorSpan.end();
    agentSpan.end();
    await filtered.flush();

    // Exporters build a span from its start event, so the processor span can parent them only when both events pass.
    const usageSpans = exporter.endedSpans().filter(s => (s.attributes as { usageOnly?: boolean }).usageOnly);
    expect(usageSpans).toHaveLength(2);
    expect(usageSpans.every(s => s.parentSpanId === agentSpan.id)).toBe(true);
  });

  it('exports no usage span under a rebuilt span that spanFilter drops', async () => {
    const worker = new DefaultObservabilityInstance({
      serviceName: 'usage-rollup-test',
      name: 'worker-instance',
      sampling: { type: SamplingStrategyType.ALWAYS },
      exporters: [exporter],
      spanFilter: span => span.type !== SpanType.PROCESSOR_RUN,
    });
    onTestFinished(() => worker.shutdown());
    const agentSpan = tracing.startSpan({ type: SpanType.AGENT_RUN, name: 'agent' });
    const processorSpan = agentSpan.createChildSpan({ type: SpanType.PROCESSOR_RUN, name: 'processor' });
    const rebuilt = worker.rebuildSpan(JSON.parse(JSON.stringify(processorSpan.exportSpan())));
    rebuilt
      .createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: "llm: 'mock'",
        tracingPolicy: { internal: InternalSpans.ALL },
      })
      .end({ attributes: { provider: 'p', model: 'm', usage: { inputTokens: 100, outputTokens: 25 } } });
    rebuilt.end();
    await worker.flush();

    expect(exporter.endedSpans().filter(s => (s.attributes as { usageOnly?: boolean }).usageOnly)).toEqual([]);
  });

  it('exports only the model and usage of a hidden model call', async () => {
    const processorSpan = tracing.startSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'output stream processor: Structured Output',
    });
    processorSpan
      .createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: "llm: 'mock'",
        tracingPolicy: { internal: InternalSpans.ALL },
      })
      .end({
        attributes: {
          provider: 'p',
          model: 'm',
          usage: { inputTokens: 100, outputTokens: 25 },
          usageOnly: false,
          parameters: { headers: { authorization: 'Bearer secret' } },
          tools: [{ name: 'lookup' }],
        } as ModelGenerationAttributes,
      });
    processorSpan.end();
    await tracing.flush();

    const usageSpans = exporter.endedSpans().filter(s => s.type !== SpanType.PROCESSOR_RUN);
    expect(usageSpans).toHaveLength(2);
    for (const span of usageSpans) {
      expect(span.attributes).toEqual({
        provider: 'p',
        model: 'm',
        usage: { inputTokens: 100, outputTokens: 25 },
        usageOnly: true,
      });
    }
  });

  it('does not run span output processors again on the parent of the usage spans', async () => {
    const processedNames: string[] = [];
    const processed = new DefaultObservabilityInstance({
      serviceName: 'usage-rollup-test',
      name: 'processed-instance',
      sampling: { type: SamplingStrategyType.ALWAYS },
      exporters: [exporter],
      spanOutputProcessors: [
        {
          name: 'record',
          process: span => {
            processedNames.push(span!.name);
            return span;
          },
          shutdown: async () => {},
        },
      ],
    });
    onTestFinished(() => processed.shutdown());
    const processorSpan = processed.startSpan({ type: SpanType.PROCESSOR_RUN, name: 'processor' });
    processorSpan
      .createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: "llm: 'mock'",
        tracingPolicy: { internal: InternalSpans.ALL },
      })
      .end({ attributes: { provider: 'p', model: 'm', usage: { inputTokens: 100, outputTokens: 25 } } });
    processorSpan.end();
    await processed.flush();

    // Once for its start and once for its end, as for a span with no hidden model call.
    expect(processedNames.filter(name => name === 'processor')).toHaveLength(2);
  });

  it('prices a hidden model call whose provider and model are set only when it starts', async () => {
    const pricing = PricingRegistry.fromModelsDev({
      openai: { models: { 'gpt-4': { cost: { input: 30, output: 60 } } } },
    });
    const pricingSpy = vi.spyOn(PricingRegistry, 'getGlobal').mockReturnValue(pricing);
    onTestFinished(() => pricingSpy.mockRestore());

    const processorSpan = tracing.startSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'output stream processor: Structured Output',
    });
    const hiddenModel = processorSpan.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'gpt-4'",
      attributes: { provider: 'openai', model: 'gpt-4' },
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    hiddenModel.end({ attributes: { usage: { inputTokens: 100, outputTokens: 25 } } });
    processorSpan.end();
    await tracing.flush();

    const usageSpan = exporter.endedSpans().find(s => s.type === SpanType.MODEL_GENERATION);
    expect(usageSpan?.attributes).toMatchObject({ provider: 'openai', model: 'gpt-4' });

    const inputMetric = exporter.metricEvents.find(e => e.metric.name === 'mastra_model_total_input_tokens');
    expect(inputMetric?.metric.costContext).toMatchObject({ provider: 'openai', model: 'gpt-4' });
    expect(inputMetric?.metric.costContext?.estimatedCost).toBeGreaterThan(0);
  });

  it('exports no MODEL_GENERATION usage span when that span type is excluded', async () => {
    const localExporter = new CollectingExporter();
    const localTracing = new DefaultObservabilityInstance({
      serviceName: 'usage-rollup-test',
      name: 'test-instance',
      sampling: { type: SamplingStrategyType.ALWAYS },
      excludeSpanTypes: [SpanType.MODEL_GENERATION],
      exporters: [localExporter],
    });

    const processorSpan = localTracing.startSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'input processor: moderation',
    });
    processorSpan
      .createChildSpan({
        type: SpanType.MODEL_GENERATION,
        name: "llm: 'mock'",
        tracingPolicy: { internal: InternalSpans.ALL },
      })
      .end({ attributes: { provider: 'p', model: 'm', usage: { inputTokens: 100, outputTokens: 25 } } });
    processorSpan.end();
    await localTracing.flush();

    expect(localExporter.endedSpans().some(s => s.type === SpanType.MODEL_GENERATION)).toBe(false);
    const inputRows = localExporter.metricEvents.filter(e => e.metric.name === 'mastra_model_total_input_tokens');
    expect(inputRows.map(e => e.metric.value)).toEqual([100]);

    await localTracing.shutdown();
  });

  it('does not roll up usage when the MODEL_GENERATION itself is exported', async () => {
    const agentSpan = tracing.startSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: visible',
    });
    const visibleModel = agentSpan.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
    });
    visibleModel.end({
      attributes: { provider: 'p', model: 'm', usage: { inputTokens: 50, outputTokens: 10 } },
    });
    agentSpan.end();
    await tracing.flush();

    const ended = exporter.endedSpans();
    const exportedAgent = ended.find(s => s.type === SpanType.AGENT_RUN)!;
    // The visible model emits its own metrics; we must NOT also double-attribute
    // its usage to the agent via internalUsage.
    expect((exportedAgent.attributes as { internalUsage?: unknown }).internalUsage).toBeUndefined();
  });

  it('emits token metrics attributed to the visible ancestor, not the hidden agent', async () => {
    const processorSpan = tracing.startSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'input processor: moderation',
      entityName: 'Moderation',
      entityId: 'moderation',
    });
    const hiddenAgent = processorSpan.createChildSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: content-moderator',
      entityName: 'Content Moderator',
      entityId: 'content-moderator',
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    const hiddenModel = hiddenAgent.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    hiddenModel.end({
      attributes: {
        provider: 'mock-provider',
        model: 'mock-model-id',
        usage: { inputTokens: 100, outputTokens: 25 },
        usageIncomplete: true,
      },
    });
    hiddenAgent.end();
    processorSpan.end();
    await tracing.flush();

    const inputMetric = exporter.metricEvents.find(e => e.metric.name === 'mastra_model_total_input_tokens');
    expect(inputMetric).toBeDefined();
    // Labels point at the processor (the visible ancestor), not the hidden agent.
    expect(inputMetric!.metric.correlationContext.entityId).toBe('moderation');
    expect(inputMetric!.metric.correlationContext.entityName).toBe('Moderation');
    expect(inputMetric!.metric.value).toBe(100);
    expect(inputMetric!.metric.labels).toMatchObject({ usageIncomplete: 'true' });

    const outputMetric = exporter.metricEvents.find(e => e.metric.name === 'mastra_model_total_output_tokens');
    expect(outputMetric).toBeDefined();
    expect(outputMetric!.metric.correlationContext.entityId).toBe('moderation');
    expect(outputMetric!.metric.value).toBe(25);
    expect(outputMetric!.metric.labels).toMatchObject({ usageIncomplete: 'true' });
  });

  it('preserves incomplete usage labels for excluded model spans', async () => {
    const localExporter = new CollectingExporter();
    const localTracing = new DefaultObservabilityInstance({
      serviceName: 'usage-rollup-test',
      name: 'test-instance',
      sampling: { type: SamplingStrategyType.ALWAYS },
      excludeSpanTypes: [SpanType.MODEL_GENERATION],
      exporters: [localExporter],
    });

    const agentSpan = localTracing.startSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: visible',
    });
    const excludedModel = agentSpan.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
    });
    excludedModel.end({
      attributes: {
        provider: 'mock-provider',
        model: 'mock-model-id',
        usage: { inputTokens: 10, outputTokens: 25 },
        usageIncomplete: true,
      },
    });
    agentSpan.end();
    await localTracing.flush();

    expect(localExporter.endedSpans().some(span => span.type === SpanType.MODEL_GENERATION)).toBe(false);
    const inputMetric = localExporter.metricEvents.find(e => e.metric.name === 'mastra_model_total_input_tokens');
    expect(inputMetric?.metric.value).toBe(10);
    expect(inputMetric?.metric.labels).toMatchObject({ usageIncomplete: 'true' });
    const outputMetric = localExporter.metricEvents.find(e => e.metric.name === 'mastra_model_total_output_tokens');
    expect(outputMetric?.metric.value).toBe(25);
    expect(outputMetric?.metric.labels).toMatchObject({ usageIncomplete: 'true' });
    expect(inputMetric?.metric.usageId).toEqual(expect.any(String));
    expect(outputMetric?.metric.usageId).toBe(inputMetric?.metric.usageId);

    await localTracing.shutdown();
  });

  it('walks past ancestors filtered by excludeSpanTypes', async () => {
    // A non-internal ancestor that matches `excludeSpanTypes` wouldn't reach
    // exporters either — picking it as the rollup target would silently lose
    // the `internalUsage` attribute. The walk must keep going.
    const localExporter = new CollectingExporter();
    const localTracing = new DefaultObservabilityInstance({
      serviceName: 'usage-rollup-test',
      name: 'test-instance',
      sampling: { type: SamplingStrategyType.ALWAYS },
      excludeSpanTypes: [SpanType.PROCESSOR_RUN],
      exporters: [localExporter],
    });

    const visibleAgent = localTracing.startSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: user-agent',
      entityName: 'User Agent',
      entityId: 'user-agent',
    });
    // PROCESSOR_RUN is dropped by excludeSpanTypes — must be skipped during rollup.
    const excludedProcessor = visibleAgent.createChildSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'input processor: moderation',
    });
    const hiddenAgent = excludedProcessor.createChildSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: content-moderator',
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    const hiddenModel = hiddenAgent.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
      tracingPolicy: { internal: InternalSpans.ALL },
    });

    hiddenModel.end({
      attributes: {
        provider: 'mock-provider',
        model: 'mock-model-id',
        usage: { inputTokens: 42, outputTokens: 9 },
      },
    });
    hiddenAgent.end();
    excludedProcessor.end();
    visibleAgent.end();
    await localTracing.flush();

    // PROCESSOR_RUN is dropped; the rollup landed on the AGENT_RUN above it
    // so both attribute and metric attribution reach an exported span.
    const ended = localExporter.endedSpans();
    expect(ended.some(s => s.type === SpanType.PROCESSOR_RUN)).toBe(false);
    const exportedAgent = ended.find(s => s.type === SpanType.AGENT_RUN)!;
    expect(exportedAgent).toBeDefined();
    expect((exportedAgent.attributes as { internalUsage?: { inputTokens?: number } }).internalUsage).toEqual({
      inputTokens: 42,
      outputTokens: 9,
    });

    const inputMetric = localExporter.metricEvents.find(e => e.metric.name === 'mastra_model_total_input_tokens');
    expect(inputMetric).toBeDefined();
    expect(inputMetric!.metric.correlationContext.entityId).toBe('user-agent');

    await localTracing.shutdown();
  });

  it('does not roll up when includeInternalSpans is true', async () => {
    const localExporter = new CollectingExporter();
    const localTracing = new DefaultObservabilityInstance({
      serviceName: 'usage-rollup-test',
      name: 'test-instance',
      sampling: { type: SamplingStrategyType.ALWAYS },
      includeInternalSpans: true,
      exporters: [localExporter],
    });

    const processorSpan = localTracing.startSpan({
      type: SpanType.PROCESSOR_RUN,
      name: 'input processor: moderation',
    });
    const hiddenAgent = processorSpan.createChildSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run: content-moderator',
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    const hiddenModel = hiddenAgent.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: 'mock'",
      tracingPolicy: { internal: InternalSpans.ALL },
    });
    hiddenModel.end({
      attributes: {
        provider: 'mock-provider',
        model: 'mock-model-id',
        usage: { inputTokens: 100, outputTokens: 25 },
      },
    });
    hiddenAgent.end();
    processorSpan.end();
    await localTracing.flush();

    // When internal spans are surfaced, the MODEL_GENERATION emits its own
    // metrics via the normal pipeline and we must not also roll its usage
    // onto the processor span.
    const processor = localExporter.endedSpans().find(s => s.type === SpanType.PROCESSOR_RUN)!;
    expect((processor.attributes as { internalUsage?: unknown }).internalUsage).toBeUndefined();

    // All three spans are exported as descendants in the trace.
    const types = localExporter.endedSpans().map(s => s.type);
    expect(types).toContain(SpanType.PROCESSOR_RUN);
    expect(types).toContain(SpanType.AGENT_RUN);
    expect(types).toContain(SpanType.MODEL_GENERATION);

    await localTracing.shutdown();
  });
});
