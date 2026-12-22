import { SpanType, TracingEventType } from '@mastra/core/observability';
import type { AnyExportedSpan } from '@mastra/core/observability';
import { DefaultObservabilityInstance } from '@mastra/observability';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LaminarExporter, otelSpanIdToUUID, otelTraceIdToUUID, stripTrailingSlash } from './tracing';

// Mock OTLP exporter so tests never hit the network.
vi.mock('@opentelemetry/exporter-trace-otlp-proto', () => ({
  OTLPTraceExporter: vi.fn().mockImplementation(function () {
    return {
      export: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

vi.mock('@opentelemetry/sdk-trace-base', () => ({
  SimpleSpanProcessor: vi.fn().mockImplementation(function () {
    return {
      onEnd: vi.fn(),
      shutdown: vi.fn().mockResolvedValue(undefined),
      forceFlush: vi.fn().mockResolvedValue(undefined),
    };
  }),
  BatchSpanProcessor: vi.fn().mockImplementation(function () {
    return {
      onEnd: vi.fn(),
      shutdown: vi.fn().mockResolvedValue(undefined),
      forceFlush: vi.fn().mockResolvedValue(undefined),
    };
  }),
}));

describe('LaminarExporter', () => {
  let exporter: LaminarExporter;

  beforeEach(() => {
    exporter = new LaminarExporter({ apiKey: 'test-api-key' });
  });

  afterEach(async () => {
    await exporter.shutdown();
    vi.restoreAllMocks();
  });

  it('computes lmnr.span.path and lmnr.span.ids_path for nested spans', async () => {
    const rootSpan = {
      id: '0000000000000001',
      traceId: '00000000000000000000000000000001',
      parentSpanId: undefined,
      type: SpanType.AGENT_RUN,
      name: 'root',
      startTime: new Date(),
      endTime: new Date(),
      isEvent: false,
      isRootSpan: true,
      tags: ['a', 'b'],
      metadata: { sessionId: 's1', userId: 'u1' },
    } as unknown as AnyExportedSpan;

    const child = {
      id: '0000000000000002',
      traceId: rootSpan.traceId,
      parentSpanId: rootSpan.id,
      type: SpanType.MODEL_GENERATION,
      name: 'gen',
      startTime: new Date(),
      endTime: new Date(),
      isEvent: false,
      isRootSpan: false,
      input: [{ role: 'user', content: 'hi' }],
      output: { text: 'hello' },
      attributes: {
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: { inputTokens: 3, outputTokens: 5, inputDetails: { cacheRead: 1, cacheWrite: 2 } },
      },
      metadata: { sessionId: 's1', userId: 'u1' },
    } as unknown as AnyExportedSpan;

    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: rootSpan });
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: child });

    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: child });
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: rootSpan });

    const processor = (exporter as any).processor;
    expect(processor).toBeDefined();
    expect(processor.onEnd).toHaveBeenCalled();

    const exportedChild = processor.onEnd.mock.calls[0][0];
    expect(exportedChild.attributes['lmnr.span.path']).toEqual(['root', 'gen']);
    expect(exportedChild.attributes['lmnr.span.ids_path']).toEqual([
      otelSpanIdToUUID(rootSpan.id),
      otelSpanIdToUUID(child.id),
    ]);

    expect(exportedChild.attributes['lmnr.span.type']).toBe('LLM');
    expect(exportedChild.attributes['lmnr.span.input']).toBe(JSON.stringify(child.input));
    expect(exportedChild.attributes['lmnr.span.output']).toBe(JSON.stringify(child.output));

    expect(exportedChild.attributes['gen_ai.system']).toBe('openai');
    expect(exportedChild.attributes['gen_ai.request.model']).toBe('gpt-4o-mini');
    expect(exportedChild.attributes['gen_ai.usage.input_tokens']).toBe(3);
    expect(exportedChild.attributes['gen_ai.usage.output_tokens']).toBe(5);
    expect(exportedChild.attributes['gen_ai.usage.cache_read_input_tokens']).toBe(1);
    expect(exportedChild.attributes['gen_ai.usage.cache_creation_input_tokens']).toBe(2);
  });

  it('frees the trace state when the end of a span is dropped', async () => {
    const span = {
      id: '0000000000000001',
      traceId: '00000000000000000000000000000001',
      type: SpanType.AGENT_RUN,
      name: 'root',
      startTime: new Date(),
      isEvent: false,
      isRootSpan: true,
    } as unknown as AnyExportedSpan;
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: span });
    expect((exporter as any).traceMap.size).toBe(1);

    await exporter.onSpanFilteredEvent({
      type: 'span_filtered',
      traceId: span.traceId,
      spanId: span.id,
      endTime: new Date(),
    });

    expect((exporter as any).traceMap.size).toBe(0);
  });

  it('converts OTEL IDs to UUIDs for evaluator score API', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, status: 200, statusText: 'OK' } as Response);

    await exporter._addScoreToTrace({
      traceId: '00000000000000000000000000000001',
      score: 0.9,
      scorerName: 'quality',
    });

    expect(fetchSpy).toHaveBeenCalled();
    const [url, req] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain('/v1/evaluators/score');
    const body = JSON.parse((req as RequestInit).body as string);
    expect(body.traceId).toBe(otelTraceIdToUUID('00000000000000000000000000000001'));

    await exporter._addScoreToTrace({
      traceId: '00000000000000000000000000000001',
      spanId: '0000000000000002',
      score: 0.1,
      scorerName: 'toxicity',
    });

    const body2 = JSON.parse(fetchSpy.mock.calls[1][1]!.body as string);
    expect(body2.spanId).toBe(otelSpanIdToUUID('0000000000000002'));
  });

  it('onScoreEvent posts the score event payload to the evaluator endpoint', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue({ ok: true, status: 200, statusText: 'OK' } as Response);

    await exporter.onScoreEvent({
      type: 'score',
      score: {
        scoreId: 'score-1',
        timestamp: new Date(),
        traceId: '00000000000000000000000000000001',
        spanId: '0000000000000002',
        scorerId: 'accuracy',
        scorerName: 'Accuracy',
        score: 0.75,
        reason: 'ok',
        metadata: { foo: 'bar' },
      },
    } as any);

    expect(fetchSpy).toHaveBeenCalled();
    const body = JSON.parse(fetchSpy.mock.calls[0][1]!.body as string);
    expect(body.name).toBe('Accuracy');
    expect(body.score).toBe(0.75);
    expect(body.spanId).toBe(otelSpanIdToUUID('0000000000000002'));
    expect(body.metadata).toMatchObject({ foo: 'bar', reason: 'ok' });
  });

  it('gives spans started under a span rebuilt from another process the full path', async () => {
    const rootSpan = {
      id: '0000000000000001',
      traceId: '00000000000000000000000000000001',
      type: SpanType.WORKFLOW_RUN,
      name: 'root',
      startTime: new Date(),
      isEvent: false,
      isRootSpan: true,
    } as unknown as AnyExportedSpan;
    const child = {
      id: '0000000000000002',
      traceId: rootSpan.traceId,
      parentSpanId: rootSpan.id,
      type: SpanType.WORKFLOW_STEP,
      name: 'step',
      startTime: new Date(),
      endTime: new Date(),
      isEvent: false,
      isRootSpan: false,
    } as unknown as AnyExportedSpan;

    // The other process exported the root's start; only its snapshot is rebuilt here.
    await exporter.onSpanRebuilt(rootSpan);
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_STARTED, exportedSpan: child });
    await exporter.exportTracingEvent({ type: TracingEventType.SPAN_ENDED, exportedSpan: child });

    const exportedChild = (exporter as any).processor.onEnd.mock.calls[0][0];
    expect(exportedChild.attributes['lmnr.span.path']).toEqual(['root', 'step']);
    expect(exportedChild.attributes['lmnr.span.ids_path']).toEqual([
      otelSpanIdToUUID(rootSpan.id),
      otelSpanIdToUUID(child.id),
    ]);
  });

  it('keeps the full path for a later child of the same rebuilt span', async () => {
    const otherProcess = new DefaultObservabilityInstance({ name: 'other', serviceName: 'test', exporters: [] });
    const snapshot = otherProcess.startSpan({ name: 'root', type: SpanType.WORKFLOW_RUN }).snapshot()!;
    const instance = new DefaultObservabilityInstance({ name: 'this', serviceName: 'test', exporters: [exporter] });
    // The exporter creates its processor on the first span.
    const onEnd = () => (exporter as any).processor?.onEnd;

    const parent = instance.rebuildSpan(snapshot);
    // The trace has no open span after the first child ends, so the exporter drops its paths.
    parent.createChildSpan({ name: 'first step', type: SpanType.WORKFLOW_STEP }).end();
    await vi.waitFor(() => expect(onEnd()).toHaveBeenCalledTimes(1));
    const later = parent.createChildSpan({ name: 'later step', type: SpanType.WORKFLOW_STEP });
    later.end();
    await vi.waitFor(() => expect(onEnd()).toHaveBeenCalledTimes(2));

    const exportedLater = onEnd().mock.calls[1][0];
    expect(exportedLater.attributes['lmnr.span.path']).toEqual(['root', 'later step']);
    expect(exportedLater.attributes['lmnr.span.ids_path']).toEqual([
      otelSpanIdToUUID(snapshot.id),
      otelSpanIdToUUID(later.id),
    ]);
  });
});

describe('stripTrailingSlash', () => {
  it('removes trailing slashes', () => {
    expect(stripTrailingSlash('https://example.com/')).toBe('https://example.com');
    expect(stripTrailingSlash('https://example.com///')).toBe('https://example.com');
  });

  it('returns the input unchanged when there is no trailing slash', () => {
    const url = 'https://example.com/path';
    expect(stripTrailingSlash(url)).toBe(url);
  });

  it('runs in linear time on pathological input (no ReDoS)', () => {
    const input = 'https://x/' + '/'.repeat(100_000);
    stripTrailingSlash('https://x/' + '/'.repeat(100)); // warm up JIT
    const start = performance.now();
    stripTrailingSlash(input);
    const elapsed = performance.now() - start;
    // Generous budget — linear implementation finishes in microseconds;
    // exponential backtracking would take seconds or hang.
    expect(elapsed).toBeLessThan(2000);
  });
});
