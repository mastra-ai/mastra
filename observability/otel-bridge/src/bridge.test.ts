/**
 * Unit tests for OtelBridge
 *
 * Note: Full integration tests with real OTEL infrastructure are in
 * observability/_examples/agent-hub/src/integration.test.ts
 *
 * These unit tests focus on the bridge's core logic and API surface.
 */

import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { createScorer } from '@mastra/core/evals';
import { Mastra } from '@mastra/core/mastra';
import type { CreateSpanOptions, LogEvent } from '@mastra/core/observability';
import { InternalSpans, SamplingStrategyType, SpanType, TracingEventType } from '@mastra/core/observability';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { DefaultObservabilityInstance, Observability, TestExporter } from '@mastra/observability';
import { context, isSpanContextValid, logs as coreLogs, trace } from '@opentelemetry/api';
import { logs as otelLogs, SeverityNumber } from '@opentelemetry/api-logs';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OtelBridge } from './bridge.js';

// OTEL invalid (no-op) IDs, returned when no SDK / tracer provider is registered
const INVALID_SPAN_ID = '0000000000000000';
const INVALID_TRACE_ID = '00000000000000000000000000000000';

describe('OtelBridge', () => {
  // Register a real (in-memory) tracer provider for tests that need the bridge
  // to produce valid span contexts. Without this, the OTEL API falls back to a
  // no-op tracer whose spans carry all-zero IDs (see issue #15589 regression
  // tests below).
  let tracerProvider: BasicTracerProvider;
  let loggerProvider: LoggerProvider;
  let logExporter: InMemoryLogRecordExporter;

  beforeAll(() => {
    tracerProvider = new BasicTracerProvider();
    trace.setGlobalTracerProvider(tracerProvider);

    logExporter = new InMemoryLogRecordExporter();
    loggerProvider = new LoggerProvider({
      processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
    });
    otelLogs.setGlobalLoggerProvider(loggerProvider);
  });

  afterAll(async () => {
    await tracerProvider.shutdown();
    await loggerProvider.shutdown();
    trace.disable();
    otelLogs.disable();
  });

  describe('createSpan', () => {
    it('should return spanIds with valid format when creating root span', () => {
      const bridge = new OtelBridge();

      const options: CreateSpanOptions<SpanType.AGENT_RUN> = {
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'test' },
      };

      const result = bridge.createSpan(options);

      expect(result).toBeDefined();
      expect(result?.spanId).toBeDefined();
      expect(result?.traceId).toBeDefined();
      // OTEL span IDs are 16 hex chars, trace IDs are 32 hex chars
      expect(result?.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(result?.traceId).toMatch(/^[0-9a-f]{32}$/);
      // The all-zero IDs also match the hex regex above, so assert explicitly
      // that we got a valid (non-no-op) span context.
      expect(result?.spanId).not.toBe(INVALID_SPAN_ID);
      expect(result?.traceId).not.toBe(INVALID_TRACE_ID);

      bridge.shutdown();
    });

    it('preserves a resumed Mastra parent instead of treating it as external', async () => {
      const bridge = new OtelBridge();
      const tracing = new DefaultObservabilityInstance({
        serviceName: 'resume-parent',
        name: 'resume-parent-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        bridge,
      });

      const span = tracing.startSpan({
        type: SpanType.GENERIC,
        name: 'resumed-agent',
        parentSpanId: '1234567890abcdef',
      })!;

      expect(span.exportSpan().parentSpanId).toBe('1234567890abcdef');
      expect(span.exportSpan().externalParentSpanId).toBeUndefined();

      span.end();
      await tracing.flush();
      await bridge.shutdown();
    });

    describe('with an ambient OTel span active', () => {
      // The suite-level BasicTracerProvider has no context manager, so
      // context.with() is a no-op there. Register a NodeTracerProvider for
      // its AsyncLocalStorage context manager; the global tracer provider
      // set in beforeAll stays in place (first registration wins).
      let nodeProvider: NodeTracerProvider;

      beforeAll(() => {
        nodeProvider = new NodeTracerProvider();
        nodeProvider.register();
      });

      afterAll(async () => {
        context.disable();
        await nodeProvider.shutdown();
      });

      it('keeps a resumed Mastra parent instead of adopting the ambient span', async () => {
        const bridge = new OtelBridge();
        const instance = new DefaultObservabilityInstance({
          serviceName: 'resume-under-ambient',
          name: 'resume-under-ambient-instance',
          sampling: { type: SamplingStrategyType.ALWAYS },
          bridge,
        });

        const ambient = trace.getTracer('ambient').startSpan('ambient-request');
        const span = context.with(trace.setSpan(context.active(), ambient), () =>
          instance.startSpan({
            type: SpanType.GENERIC,
            name: 'resumed-run',
            parentSpanId: '1234567890abcdef',
          }),
        )!;
        ambient.end();

        const exported = span.exportSpan();
        expect(exported.parentSpanId).toBe('1234567890abcdef');
        expect(exported.parentSpanId).not.toBe(ambient.spanContext().spanId);
        expect(exported.externalParentSpanId).toBe(ambient.spanContext().spanId);

        span.end();
        await instance.flush();
        await bridge.shutdown();
      });

      it("keeps the initial run's ambient parent on a resume served under another ambient span", async () => {
        let calls = 0;
        const model = new MockLanguageModelV2({
          doGenerate: async () => ({
            content:
              ++calls === 1
                ? [{ type: 'tool-call' as const, toolCallId: 'call-1', toolName: 'confirm', input: '{}' }]
                : [{ type: 'text' as const, text: 'Approved.' }],
            finishReason: calls === 1 ? ('tool-calls' as const) : ('stop' as const),
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
          }),
        });
        const agent = new Agent({
          id: 'ambient-resume',
          name: 'Ambient resume',
          instructions: 'Request approval, then answer.',
          model,
          tools: {
            confirm: createTool({
              id: 'confirm',
              description: 'Request approval',
              requireApproval: true,
              execute: async () => ({ approved: true }),
            }),
          },
        });
        const exporter = new TestExporter();
        const mastra = new Mastra({
          agents: { agent },
          storage: new InMemoryStore(),
          logger: false,
          observability: new Observability({
            configs: { default: { serviceName: 'ambient-resume', bridge: new OtelBridge(), exporters: [exporter] } },
          }),
        });
        const underAmbient = async <T>(name: string, fn: () => Promise<T>) => {
          const ambient = trace.getTracer('ambient').startSpan(name);
          try {
            return { ambient, result: await context.with(trace.setSpan(context.active(), ambient), fn) };
          } finally {
            ambient.end();
          }
        };

        try {
          const start = await underAmbient('start request', () =>
            agent.generate('Start.', { runId: 'ambient-resume' }),
          );
          expect(start.result.finishReason).toBe('suspended');
          const resume = await underAmbient('resume request', () =>
            agent.resumeGenerate({ approved: true }, { runId: 'ambient-resume', toolCallId: 'call-1' }),
          );
          expect(resume.result.text).toBe('Approved.');

          const [initial, resumed] = exporter.getSpansByType(SpanType.AGENT_RUN);
          expect(initial!.externalParentSpanId).toBe(start.ambient.spanContext().spanId);
          expect(resumed).toMatchObject({
            traceId: initial!.traceId,
            parentSpanId: initial!.id,
            resumedFromSpanId: initial!.id,
            externalParentSpanId: start.ambient.spanContext().spanId,
          });
        } finally {
          await mastra.shutdown();
        }
      });

      it('reports an ambient parent as external on a bridged root', async () => {
        const bridge = new OtelBridge();
        const instance = new DefaultObservabilityInstance({
          serviceName: 'bridged-root',
          name: 'bridged-root-instance',
          sampling: { type: SamplingStrategyType.ALWAYS },
          bridge,
        });

        const ambient = trace.getTracer('ambient').startSpan('ambient-request');
        const span = context.with(trace.setSpan(context.active(), ambient), () =>
          instance.startSpan({
            type: SpanType.GENERIC,
            name: 'bridged-root-run',
          }),
        )!;
        ambient.end();

        const exported = span.exportSpan();
        expect(exported.parentSpanId).toBeUndefined();
        expect(exported.externalParentSpanId).toBe(ambient.spanContext().spanId);

        span.end();
        await instance.flush();
        await bridge.shutdown();
      });

      it('keeps a live scorer run out of the trace of the agent run it scored', async () => {
        // A live scorer starts after the reply, still inside the request's async context.
        const model = new MockLanguageModelV2({
          doGenerate: async () => ({
            content: [{ type: 'text' as const, text: 'Paris.' }],
            finishReason: 'stop' as const,
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
          }),
        });
        const answered = createScorer({ id: 'answered', description: 'Checks for a reply', type: 'agent' });
        const agent = new Agent({
          id: 'scored-agent',
          name: 'Scored agent',
          instructions: 'Answer.',
          model,
          scorers: {
            answered: { scorer: answered.generateScore(() => 1), sampling: { type: 'ratio', rate: 1 } },
          },
        });
        const exporter = new TestExporter();
        const otelExporter = new InMemorySpanExporter();
        const otelProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(otelExporter)] });
        const mastra = new Mastra({
          agents: { agent },
          storage: new InMemoryStore(),
          logger: false,
          observability: new Observability({
            configs: {
              default: {
                serviceName: 'live-scorer',
                bridge: new OtelBridge({ tracerProvider: otelProvider }),
                exporters: [exporter],
              },
            },
          }),
        });

        try {
          const request = trace.getTracer('ambient').startSpan('POST /chat');
          await context.with(trace.setSpan(context.active(), request), () => agent.generate('Capital of France?'));
          request.end();
          await vi.waitFor(() => expect(exporter.getSpansByType(SpanType.SCORER_RUN)).toHaveLength(1));

          const [agentRun] = exporter.getSpansByType(SpanType.AGENT_RUN);
          const [scorerRun] = exporter.getSpansByType(SpanType.SCORER_RUN);
          expect(agentRun!.traceId).toBe(request.spanContext().traceId);
          expect(scorerRun!.traceId).not.toBe(agentRun!.traceId);
          expect(scorerRun!.externalParentSpanId).toBeUndefined();

          const otelScorerRun = otelExporter
            .getFinishedSpans()
            .find(span => span.spanContext().spanId === scorerRun!.id);
          expect(otelScorerRun!.links).toMatchObject([
            { context: { traceId: agentRun!.traceId, spanId: agentRun!.id } },
          ]);
        } finally {
          await mastra.shutdown();
          await otelProvider.shutdown();
        }
      });

      it('joins the trace an HTTP server span continued from the caller, and keeps the link to the caller', async () => {
        // HTTP instrumentation continues the caller's `traceparent` header, so the
        // request span starts under the HTTP server span, in the caller's trace.
        const bridge = new OtelBridge();
        const instance = new DefaultObservabilityInstance({
          serviceName: 'served-request',
          name: 'served-request-instance',
          sampling: { type: SamplingStrategyType.ALWAYS },
          bridge,
        });
        const caller = { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331' };
        const remote = trace.setSpanContext(context.active(), { ...caller, traceFlags: 1, isRemote: true });
        const httpSpan = trace.getTracer('http').startSpan('POST /mcp', {}, remote);

        const span = context.with(trace.setSpan(remote, httpSpan), () =>
          instance.startSpan({
            type: SpanType.MCP_SERVER_REQUEST,
            name: 'tools/call weather',
            links: [caller],
          }),
        )!;

        const exported = span.exportSpan();
        expect(exported.traceId).toBe(caller.traceId);
        expect(exported.externalParentSpanId).toBe(httpSpan.spanContext().spanId);
        expect(exported.links).toEqual([caller]);
        const otelSpan = (bridge as any).otelSpanMap.get(span.id).otelSpan;
        expect(otelSpan.links).toEqual([{ context: { ...caller, traceFlags: 1, isRemote: true } }]);

        span.end();
        httpSpan.end();
        await instance.flush();
        await bridge.shutdown();
      });

      it('classifies a Mastra-created ambient span as an internal parent', async () => {
        // executeInContext runs code inside a Mastra span's OTel context. A
        // root created there inherits that span as its ambient parent — but
        // it IS in Mastra storage, so it must not be reported as external.
        const bridge = new OtelBridge();
        const instance = new DefaultObservabilityInstance({
          serviceName: 'nested-root',
          name: 'nested-root-instance',
          sampling: { type: SamplingStrategyType.ALWAYS },
          bridge,
        });

        const outerSpan = instance.startSpan({
          type: SpanType.GENERIC,
          name: 'outer-mastra-span',
        })!;

        const nestedRoot = bridge.executeInContextSync(outerSpan.id, () =>
          instance.startSpan({
            type: SpanType.GENERIC,
            name: 'nested-root-run',
          }),
        )!;

        const exported = nestedRoot.exportSpan();
        expect(exported.parentSpanId).toBe(outerSpan.id);
        expect(exported.externalParentSpanId).toBeUndefined();

        nestedRoot.end();
        outerSpan.end();
        await instance.flush();
        await bridge.shutdown();
      });
    });

    it('should handle errors gracefully and return undefined on failure', () => {
      const bridge = new OtelBridge();

      // Pass invalid options to trigger error path
      const result = bridge.createSpan(null as any);

      expect(result).toBeUndefined();

      bridge.shutdown();
    });

    // Regression tests for https://github.com/mastra-ai/mastra/issues/20771
    //
    // A workflow resumed after suspend restores traceId + parentSpanId from the
    // persisted snapshot, but the parent OTEL span ended when the run suspended
    // (possibly in another process) so it is not in the bridge's span map. The
    // bridge must parent the span under a remote span context built from the
    // persisted IDs instead of dropping them and starting a new trace.
    describe('when restoring a persisted trace context', () => {
      it('continues the persisted trace when the parent span is no longer live', () => {
        const bridge = new OtelBridge();

        const persistedTraceId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
        const persistedParentSpanId = '1a2b3c4d5e6f7081';

        const result = bridge.createSpan({
          type: SpanType.WORKFLOW_RUN,
          name: 'workflow run (resumed)',
          attributes: {},
          traceId: persistedTraceId,
          parentSpanId: persistedParentSpanId,
        });

        expect(result?.traceId).toBe(persistedTraceId);
        expect(result?.parentSpanId).toBe(persistedParentSpanId);
        expect(result?.spanId).toMatch(/^[0-9a-f]{16}$/);
        expect(result?.spanId).not.toBe(persistedParentSpanId);

        bridge.shutdown();
      });

      it('continues the trace of a parent rebuilt from a snapshot in this process', () => {
        const bridge = new OtelBridge();

        // The parent started in another process: its ids are known, but no OTEL span of it lives here.
        const rebuiltParent = {
          id: '1a2b3c4d5e6f7081',
          traceId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
          isInternal: false,
        };

        const result = bridge.createSpan({
          type: SpanType.WORKFLOW_STEP,
          name: 'child of rebuilt parent',
          attributes: {},
          parent: rebuiltParent as any,
        });

        expect(result?.traceId).toBe(rebuiltParent.traceId);
        expect(result?.parentSpanId).toBe(rebuiltParent.id);
        expect(result?.externalParentSpanId).toBeUndefined();

        bridge.shutdown();
      });

      it('prefers a live parent span over the persisted IDs', () => {
        const bridge = new OtelBridge();

        const parentIds = bridge.createSpan({
          type: SpanType.WORKFLOW_RUN,
          name: 'live parent',
          attributes: {},
        });
        expect(parentIds).toBeDefined();

        const liveParent = {
          id: parentIds!.spanId,
          traceId: parentIds!.traceId,
          isInternal: false,
        };

        const result = bridge.createSpan({
          type: SpanType.WORKFLOW_STEP,
          name: 'child of live parent',
          attributes: {},
          parent: liveParent as any,
          traceId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
          parentSpanId: '1a2b3c4d5e6f7081',
        });

        expect(result?.traceId).toBe(parentIds!.traceId);
        expect(result?.parentSpanId).toBe(parentIds!.spanId);

        bridge.shutdown();
      });

      it('ignores malformed persisted IDs and falls back to the active context', () => {
        const bridge = new OtelBridge();

        const result = bridge.createSpan({
          type: SpanType.WORKFLOW_RUN,
          name: 'workflow run (resumed)',
          attributes: {},
          traceId: 'not-a-valid-trace-id',
          parentSpanId: 'nope',
        });

        // Falls back to a fresh trace rather than emitting garbage trace links
        expect(result?.traceId).toMatch(/^[0-9a-f]{32}$/);
        expect(result?.traceId).not.toBe('not-a-valid-trace-id');
        expect(result?.parentSpanId).toBeUndefined();

        bridge.shutdown();
      });
    });

    describe('with span links', () => {
      const startLink = { traceId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', spanId: '1a2b3c4d5e6f7081' };
      const lateLink = { traceId: 'b1b2c3d4e5f60718293a4b5c6d7e8f90', spanId: '2a2b3c4d5e6f7081' };

      it('starts the OpenTelemetry span with links to valid linked spans, in a new trace when no context is active', () => {
        const bridge = new OtelBridge();
        const startSpan = vi.spyOn((bridge as any).otelTracer, 'startSpan');

        const result = bridge.createSpan({
          type: SpanType.MCP_SERVER_REQUEST,
          name: 'tools/call weather',
          attributes: {},
          links: [startLink, { traceId: 'not-a-trace-id', spanId: 'nope' }],
        });

        const options = startSpan.mock.calls[0]![1] as { links?: Array<{ context: Record<string, unknown> }> };
        expect(options.links).toEqual([{ context: { ...startLink, traceFlags: 1, isRemote: true } }]);
        expect(result?.traceId).not.toBe(startLink.traceId);
        expect(result?.externalParentSpanId).toBeUndefined();

        startSpan.mockRestore();
        bridge.shutdown();
      });

      it('adds links set after the span started when the span ends', async () => {
        const bridge = new OtelBridge();
        bridge.init({ config: { serviceName: 'late-links' } } as any);
        const ids = bridge.createSpan({
          type: SpanType.MCP_TOOL_CALL,
          name: 'tool',
          attributes: {},
          links: [startLink],
        })!;
        const otelSpan = (bridge as any).otelSpanMap.get(ids.spanId).otelSpan;
        const addLinks = vi.spyOn(otelSpan, 'addLinks');

        await bridge.exportTracingEvent({
          type: TracingEventType.SPAN_ENDED,
          exportedSpan: {
            id: ids.spanId,
            traceId: ids.traceId,
            name: 'tool',
            type: SpanType.MCP_TOOL_CALL,
            startTime: new Date(),
            endTime: new Date(),
            isEvent: false,
            isRootSpan: true,
            links: [startLink, lateLink],
          },
        } as any);

        expect(addLinks).toHaveBeenCalledTimes(1);
        expect(addLinks.mock.calls[0]![0]).toEqual([{ context: { ...lateLink, traceFlags: 1, isRemote: true } }]);
        await bridge.shutdown();
      });
    });

    // Regression tests for https://github.com/mastra-ai/mastra/issues/15589
    //
    // When no OTEL SDK / tracer provider is registered, `trace.getTracer(...)`
    // returns a no-op tracer whose spans have INVALID_SPAN_ID / INVALID_TRACE_ID.
    // The bridge must NOT hand those zero IDs back to core — doing so causes all
    // spans to collapse onto the same ID, which breaks TrackingExporter's
    // parent-matching queue and pegs CPU at ~100% via setImmediate reschedules.
    describe('when no OTEL SDK is registered', () => {
      // Tear down the suite-level provider so the OTEL API falls back to its
      // no-op tracer, exactly reproducing a user who forgot to wire up sdk-node.
      beforeAll(() => {
        trace.disable();
      });

      afterAll(() => {
        trace.setGlobalTracerProvider(tracerProvider);
      });

      it('should return undefined (not zero IDs) so core can generate valid IDs', () => {
        // In this test environment, no SDK / tracer provider is registered,
        // so the OTEL API is in its no-op state. This mirrors a real user
        // who configures OtelBridge without also wiring up @opentelemetry/sdk-node.
        const bridge = new OtelBridge();

        const options: CreateSpanOptions<SpanType.AGENT_RUN> = {
          type: SpanType.AGENT_RUN,
          name: 'test-agent',
          attributes: { agentId: 'test' },
        };

        const result = bridge.createSpan(options);

        // Expected: bridge detects invalid span context and returns undefined,
        // letting DefaultSpan fall through to its own ID generator.
        expect(result).toBeUndefined();

        bridge.shutdown();
      });

      it('should not return the invalid (all-zero) OTEL span/trace IDs', () => {
        const bridge = new OtelBridge();

        const options: CreateSpanOptions<SpanType.AGENT_RUN> = {
          type: SpanType.AGENT_RUN,
          name: 'test-agent',
          attributes: { agentId: 'test' },
        };

        const result = bridge.createSpan(options);

        // If the bridge does return something, it must be a valid span context.
        if (result) {
          expect(result.spanId).not.toBe(INVALID_SPAN_ID);
          expect(result.traceId).not.toBe(INVALID_TRACE_ID);
          expect(
            isSpanContextValid({
              spanId: result.spanId,
              traceId: result.traceId,
              traceFlags: 0,
            }),
          ).toBe(true);
        }

        bridge.shutdown();
      });

      it('should consistently return undefined across multiple createSpan calls', () => {
        // With the bug, every span shared spanId "0000000000000000" and
        // traceId "00...00", which is what caused TrackingExporter to
        // infinite-loop trying to match children to parents. The fix makes
        // every call return undefined so core generates unique IDs itself.
        const bridge = new OtelBridge();

        const options: CreateSpanOptions<SpanType.AGENT_RUN> = {
          type: SpanType.AGENT_RUN,
          name: 'test-agent',
          attributes: { agentId: 'test' },
        };

        const a = bridge.createSpan(options);
        const b = bridge.createSpan(options);

        expect(a).toBeUndefined();
        expect(b).toBeUndefined();

        bridge.shutdown();
      });

      // Regression tests for https://github.com/mastra-ai/mastra/issues/24950
      it('warns once, with an actionable message, across many createSpan calls', () => {
        const bridge = new OtelBridge();
        const warn = vi.spyOn(bridge['logger'], 'warn');

        for (let i = 0; i < 3; i++) {
          bridge.createSpan({ type: SpanType.AGENT_RUN, name: 'test-agent', attributes: { agentId: 'test' } });
        }

        expect(warn).toHaveBeenCalledTimes(1);
        const message = String(warn.mock.calls[0]![0]);
        expect(message).toContain('No OpenTelemetry tracer provider is registered globally');
        expect(message).toContain('new OtelBridge({ tracerProvider })');
        expect(message).toContain('https://mastra.ai/reference/observability/tracing/bridges/otel#setup-requirements');

        bridge.shutdown();
      });

      it('names the passed tracerProvider as the cause when it is a no-op', () => {
        const bridge = new OtelBridge({ tracerProvider: trace.getTracerProvider() });
        const warn = vi.spyOn(bridge['logger'], 'warn');

        bridge.createSpan({ type: SpanType.AGENT_RUN, name: 'test-agent', attributes: { agentId: 'test' } });

        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]![0])).toContain(
          'The tracerProvider passed to OtelBridge returned a no-op span',
        );

        bridge.shutdown();
      });

      it('does not reuse the parent span ID when the no-op tracer has a valid parent', () => {
        // The no-op tracer hands back a span wrapping the parent's span
        // context. Its IDs are valid, but reusing them would give every
        // Mastra span the parent's span ID.
        const bridge = new OtelBridge();
        const warn = vi.spyOn(bridge['logger'], 'warn');

        const result = bridge.createSpan({
          type: SpanType.AGENT_RUN,
          name: 'resumed-agent',
          attributes: { agentId: 'test' },
          traceId: '0af7651916cd43dd8448eb211c80319c',
          parentSpanId: 'b7ad6b7169203331',
        });

        expect(result).toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);

        bridge.shutdown();
      });

      it('does not warn per span when those spans end', async () => {
        const bridge = new OtelBridge();
        const instance = new DefaultObservabilityInstance({
          serviceName: 'no-sdk',
          name: 'no-sdk-instance',
          sampling: { type: SamplingStrategyType.ALWAYS },
          bridge,
        });
        const warn = vi.spyOn(bridge['logger'], 'warn');

        const root = instance.startSpan({ type: SpanType.AGENT_RUN, name: 'agent', attributes: { agentId: 'a' } })!;
        root.createChildSpan({ type: SpanType.GENERIC, name: 'child' }).end();
        root.end();
        await instance.flush();

        expect(warn).toHaveBeenCalledTimes(1);
        await bridge.shutdown();
      });
    });

    it('does not warn when a tracer provider is registered', () => {
      const bridge = new OtelBridge();
      const warn = vi.spyOn(bridge['logger'], 'warn');

      const result = bridge.createSpan({
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'test' },
      });

      expect(result).toBeDefined();
      expect(warn).not.toHaveBeenCalled();

      bridge.shutdown();
    });
  });

  describe('executeInContext', () => {
    it('should execute function when span exists', async () => {
      const bridge = new OtelBridge();

      const options: CreateSpanOptions<SpanType.AGENT_RUN> = {
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'test' },
      };

      const spanIds = bridge.createSpan(options);
      expect(spanIds).toBeDefined();

      let executed = false;
      const result = await bridge.executeInContext(spanIds!.spanId, async () => {
        executed = true;
        return 'test-result';
      });

      expect(executed).toBe(true);
      expect(result).toBe('test-result');

      bridge.shutdown();
    });

    it('should execute function even when span not found', async () => {
      const bridge = new OtelBridge();

      let executed = false;
      const result = await bridge.executeInContext('non-existent-span', async () => {
        executed = true;
        return 'still-works';
      });

      expect(executed).toBe(true);
      expect(result).toBe('still-works');

      bridge.shutdown();
    });
  });

  describe('executeInContextSync', () => {
    it('should execute sync function when span exists', () => {
      const bridge = new OtelBridge();

      const options: CreateSpanOptions<SpanType.AGENT_RUN> = {
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'test' },
      };

      const spanIds = bridge.createSpan(options);
      expect(spanIds).toBeDefined();

      let executed = false;
      const result = bridge.executeInContextSync(spanIds!.spanId, () => {
        executed = true;
        return 42;
      });

      expect(executed).toBe(true);
      expect(result).toBe(42);

      bridge.shutdown();
    });

    it('should execute sync function even when span not found', () => {
      const bridge = new OtelBridge();

      let executed = false;
      const result = bridge.executeInContextSync('non-existent-span', () => {
        executed = true;
        return 42;
      });

      expect(executed).toBe(true);
      expect(result).toBe(42);

      bridge.shutdown();
    });
  });

  describe('shutdown', () => {
    it('should complete successfully', async () => {
      const bridge = new OtelBridge();

      // Create a span
      const options: CreateSpanOptions<SpanType.AGENT_RUN> = {
        type: SpanType.AGENT_RUN,
        name: 'test-agent',
        attributes: { agentId: 'test' },
      };

      bridge.createSpan(options);

      // Shutdown should not throw
      await expect(bridge.shutdown()).resolves.toBeUndefined();
    });
  });

  describe('flush with global providers', () => {
    it('flushes the tracer provider registered globally through the API proxy', async () => {
      // trace.getTracerProvider() returns the API's ProxyTracerProvider, which
      // has no forceFlush of its own; the bridge must reach the delegate.
      const forceFlush = vi.spyOn(tracerProvider, 'forceFlush');
      try {
        const bridge = new OtelBridge();
        await bridge.flush();

        expect(forceFlush).toHaveBeenCalledTimes(1);
        await bridge.shutdown();
      } finally {
        forceFlush.mockRestore();
      }
    });

    it('flushes a logger provider registered after the bridge was constructed', async () => {
      otelLogs.disable();
      const lateLoggerProvider = new LoggerProvider({
        processors: [new SimpleLogRecordProcessor({ exporter: new InMemoryLogRecordExporter() })],
      });
      const forceFlush = vi.spyOn(lateLoggerProvider, 'forceFlush');
      try {
        const bridge = new OtelBridge();
        otelLogs.setGlobalLoggerProvider(lateLoggerProvider);

        await bridge.flush();

        expect(forceFlush).toHaveBeenCalledTimes(1);
        await bridge.shutdown();
      } finally {
        forceFlush.mockRestore();
        await lateLoggerProvider.shutdown();
        otelLogs.disable();
        otelLogs.setGlobalLoggerProvider(loggerProvider);
      }
    });

    it('ends leftover spans before flushing on shutdown', async () => {
      const calls: string[] = [];
      const customProvider = new BasicTracerProvider({
        spanProcessors: [
          {
            onStart: () => {},
            onEnd: () => calls.push('end'),
            forceFlush: async () => {
              calls.push('flush');
            },
            shutdown: async () => {},
          },
        ],
      });
      const bridge = new OtelBridge({ tracerProvider: customProvider });

      const result = bridge.createSpan({
        type: SpanType.AGENT_RUN,
        name: 'left-open',
        attributes: { agentId: 'test' },
      } as CreateSpanOptions<SpanType.AGENT_RUN>);
      expect(result).toBeDefined();

      await bridge.shutdown();

      expect(calls).toEqual(['end', 'flush']);
      await customProvider.shutdown();
    });
  });

  describe('bridge name', () => {
    it('should have name "otel"', () => {
      const bridge = new OtelBridge();
      expect(bridge.name).toBe('otel');
      bridge.shutdown();
    });
  });

  describe('Tags Support', () => {
    it('should include tags as mastra.tags attribute for root spans with tags', async () => {
      // This test verifies that tags are included in the OTEL span attributes
      // OtelBridge uses SpanConverter which should set mastra.tags on root spans
      const { SpanConverter } = await import('@mastra/otel-exporter');
      const converter = new SpanConverter({
        format: 'GenAI_v1_41_0',
        packageName: 'test',
      });

      const rootSpanWithTags = {
        id: 'root-with-tags',
        traceId: 'trace-with-tags',
        type: SpanType.AGENT_RUN,
        name: 'tagged-agent',
        startTime: new Date(),
        endTime: new Date(),
        isRootSpan: true,
        attributes: { agentId: 'agent-123' },
        tags: ['production', 'experiment-v2', 'user-request'],
      } as any;

      const readableSpan = await converter.convertSpan(rootSpanWithTags);

      // Tags should be present as mastra.tags attribute (JSON-stringified for backend compatibility)
      expect(readableSpan.attributes['mastra.tags']).toBeDefined();
      expect(readableSpan.attributes['mastra.tags']).toBe(
        JSON.stringify(['production', 'experiment-v2', 'user-request']),
      );
    });

    it('should not include mastra.tags attribute for child spans', async () => {
      const { SpanConverter } = await import('@mastra/otel-exporter');
      const converter = new SpanConverter({
        format: 'GenAI_v1_41_0',
        packageName: 'test',
      });

      const childSpanWithTags = {
        id: 'child-with-tags',
        traceId: 'trace-parent',
        parentSpanId: 'root-span-id',
        type: SpanType.TOOL_CALL,
        name: 'child-tool',
        startTime: new Date(),
        endTime: new Date(),
        isRootSpan: false,
        attributes: { toolId: 'calculator' },
        tags: ['should-not-appear'],
      } as any;

      const readableSpan = await converter.convertSpan(childSpanWithTags);

      // Tags should NOT be present on child spans
      expect(readableSpan.attributes['mastra.tags']).toBeUndefined();
    });

    it('should not include mastra.tags attribute when tags is empty or undefined', async () => {
      const { SpanConverter } = await import('@mastra/otel-exporter');
      const converter = new SpanConverter({
        format: 'GenAI_v1_41_0',
        packageName: 'test',
      });

      const rootSpanNoTags = {
        id: 'root-no-tags',
        traceId: 'trace-no-tags',
        type: SpanType.AGENT_RUN,
        name: 'agent-no-tags',
        startTime: new Date(),
        endTime: new Date(),
        isRootSpan: true,
        attributes: { agentId: 'agent-123' },
        tags: [],
      } as any;

      const readableSpan = await converter.convertSpan(rootSpanNoTags);

      // Tags should NOT be present when array is empty
      expect(readableSpan.attributes['mastra.tags']).toBeUndefined();
    });
  });

  describe('onLogEvent', () => {
    function makeLogEvent(overrides: Partial<LogEvent['log']> = {}): LogEvent {
      return {
        type: 'log',
        log: {
          logId: 'log-1',
          timestamp: new Date(),
          level: 'info',
          message: 'hello',
          ...overrides,
        },
      };
    }

    it('emits a log record through the global LoggerProvider with mapped severity and body', async () => {
      logExporter.reset();
      const bridge = new OtelBridge();

      await bridge.onLogEvent(makeLogEvent({ level: 'warn', message: 'something happened' }));

      const records = logExporter.getFinishedLogRecords();
      expect(records).toHaveLength(1);
      expect(records[0]!.body).toBe('something happened');
      expect(records[0]!.severityNumber).toBe(SeverityNumber.WARN);
      expect(records[0]!.severityText).toBe('WARN');
    });

    it('attaches mastra.traceId / mastra.spanId attributes when the log carries trace context', async () => {
      logExporter.reset();
      const bridge = new OtelBridge();

      await bridge.onLogEvent(
        makeLogEvent({
          traceId: '0af7651916cd43dd8448eb211c80319c',
          spanId: 'b7ad6b7169203331',
        }),
      );

      const records = logExporter.getFinishedLogRecords();
      expect(records).toHaveLength(1);
      expect(records[0]!.attributes['mastra.traceId']).toBe('0af7651916cd43dd8448eb211c80319c');
      expect(records[0]!.attributes['mastra.spanId']).toBe('b7ad6b7169203331');
    });

    it('emits the OTEL log record with the trace context for the matching Mastra span', async () => {
      logExporter.reset();
      const bridge = new OtelBridge();

      const ids = bridge.createSpan({
        type: SpanType.AGENT_RUN,
        name: 'agent',
        attributes: {},
      } as CreateSpanOptions<SpanType.AGENT_RUN>);
      expect(ids).toBeDefined();

      await bridge.onLogEvent(makeLogEvent({ traceId: ids!.traceId, spanId: ids!.spanId, message: 'inside agent' }));

      const records = logExporter.getFinishedLogRecords();
      expect(records).toHaveLength(1);
      // The OTEL SDK populates spanContext on the log record from the emit-time Context.
      const spanContext = records[0]!.spanContext;
      expect(spanContext?.traceId).toBe(ids!.traceId);
      expect(spanContext?.spanId).toBe(ids!.spanId);
    });

    it('falls back to a SpanContext built from raw IDs when the span is not in the local map', async () => {
      logExporter.reset();
      const bridge = new OtelBridge();

      const traceId = '11111111111111111111111111111111';
      const spanId = '2222222222222222';
      await bridge.onLogEvent(makeLogEvent({ traceId, spanId, message: 'orphan' }));

      const records = logExporter.getFinishedLogRecords();
      expect(records).toHaveLength(1);
      expect(records[0]!.spanContext?.traceId).toBe(traceId);
      expect(records[0]!.spanContext?.spanId).toBe(spanId);
    });

    it('emits without a spanContext when the log carries no trace IDs', async () => {
      logExporter.reset();
      const bridge = new OtelBridge();

      await bridge.onLogEvent(makeLogEvent({ message: 'no trace context' }));

      const records = logExporter.getFinishedLogRecords();
      expect(records).toHaveLength(1);
      expect(records[0]!.spanContext).toBeUndefined();
    });

    it('is a silent no-op when no global LoggerProvider is registered', async () => {
      // Tear down the suite-level LoggerProvider so otelLogs.getLogger(...)
      // resolves to a NoopLogger via the api-logs proxy. This mirrors a real
      // user who configures OtelBridge without also wiring up sdk-logs.
      otelLogs.disable();
      try {
        const bridge = new OtelBridge();
        logExporter.reset();

        await expect(bridge.onLogEvent(makeLogEvent({ message: 'dropped silently' }))).resolves.toBeUndefined();

        // The in-memory exporter is not on the registered provider any more,
        // so it should never receive the record either.
        expect(logExporter.getFinishedLogRecords()).toHaveLength(0);
      } finally {
        otelLogs.setGlobalLoggerProvider(loggerProvider);
      }
    });
  });

  // An app on OpenTelemetry JS SDK 3 registers its LoggerProvider with `logs`
  // from `@opentelemetry/api`. That registry is separate from the one in
  // `@opentelemetry/api-logs`, which SDK 2 apps use. (#29695)
  describe('LoggerProvider registered through @opentelemetry/api', () => {
    function makeLogEvent(message: string): LogEvent {
      return { type: 'log', log: { logId: 'log-1', timestamp: new Date(), level: 'info', message } };
    }

    function makeProvider() {
      const exporter = new InMemoryLogRecordExporter();
      const provider = new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] });
      return { exporter, provider };
    }

    /** Runs `fn` with nothing in the api-logs registry, as in an app that only has SDK 3. */
    async function withOnlyCoreRegistry(fn: () => Promise<void>): Promise<void> {
      otelLogs.disable();
      try {
        await fn();
      } finally {
        coreLogs.disable();
        otelLogs.setGlobalLoggerProvider(loggerProvider);
      }
    }

    it('delivers Mastra logs to the app log exporter (#29695)', async () => {
      await withOnlyCoreRegistry(async () => {
        const { exporter, provider } = makeProvider();
        coreLogs.setGlobalLoggerProvider(provider);

        const bridge = new OtelBridge();
        await bridge.onLogEvent(makeLogEvent('from an SDK 3 app'));

        expect(exporter.getFinishedLogRecords().map(record => record.body)).toEqual(['from an SDK 3 app']);
        await bridge.shutdown();
      });
    });

    it('delivers Mastra logs when the provider is registered after the bridge is constructed', async () => {
      await withOnlyCoreRegistry(async () => {
        const bridge = new OtelBridge();
        await bridge.onLogEvent(makeLogEvent('before registration'));

        const { exporter, provider } = makeProvider();
        coreLogs.setGlobalLoggerProvider(provider);
        await bridge.onLogEvent(makeLogEvent('after registration'));

        expect(exporter.getFinishedLogRecords().map(record => record.body)).toEqual(['after registration']);
        await bridge.shutdown();
      });
    });

    it('flushes the provider on flush()', async () => {
      await withOnlyCoreRegistry(async () => {
        const { provider } = makeProvider();
        const forceFlush = vi.spyOn(provider, 'forceFlush');
        coreLogs.setGlobalLoggerProvider(provider);

        const bridge = new OtelBridge();
        await bridge.flush();

        expect(forceFlush).toHaveBeenCalledTimes(1);
        await bridge.shutdown();
      });
    });

    it('says once at debug level that logs are not exported when no provider is registered anywhere', async () => {
      await withOnlyCoreRegistry(async () => {
        const debug = vi.fn();
        const bridge = new OtelBridge();
        bridge.__setLogger({ debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any);

        await bridge.onLogEvent(makeLogEvent('dropped'));
        await bridge.onLogEvent(makeLogEvent('dropped again'));

        const notes = debug.mock.calls.filter(([message]) => String(message).includes('logger provider'));
        expect(notes).toHaveLength(1);
        await bridge.shutdown();
      });
    });
  });

  describe('custom providers', () => {
    it('should use a custom tracerProvider to create spans without touching the global', async () => {
      trace.disable();
      try {
        const customProvider = new BasicTracerProvider();
        const bridge = new OtelBridge({ tracerProvider: customProvider });

        const result = bridge.createSpan({
          type: SpanType.AGENT_RUN,
          name: 'custom-provider-agent',
          attributes: { agentId: 'test' },
        } as CreateSpanOptions<SpanType.AGENT_RUN>);

        expect(result).toBeDefined();
        expect(result?.spanId).toMatch(/^[0-9a-f]{16}$/);
        expect(result?.traceId).toMatch(/^[0-9a-f]{32}$/);
        expect(result?.spanId).not.toBe(INVALID_SPAN_ID);
        expect(result?.traceId).not.toBe(INVALID_TRACE_ID);

        await bridge.shutdown();
        await customProvider.shutdown();
      } finally {
        trace.setGlobalTracerProvider(tracerProvider);
      }
    });

    it('should use a custom loggerProvider to emit logs without touching the global', async () => {
      otelLogs.disable();
      try {
        const customLogExporter = new InMemoryLogRecordExporter();
        const customLoggerProvider = new LoggerProvider({
          processors: [new SimpleLogRecordProcessor({ exporter: customLogExporter })],
        });
        const bridge = new OtelBridge({ loggerProvider: customLoggerProvider });

        await bridge.onLogEvent({
          type: 'log',
          log: {
            logId: 'custom-log-1',
            timestamp: new Date(),
            level: 'info',
            message: 'routed to custom provider',
          },
        });

        const records = customLogExporter.getFinishedLogRecords();
        expect(records).toHaveLength(1);
        expect(records[0]!.body).toBe('routed to custom provider');

        logExporter.reset();
        expect(logExporter.getFinishedLogRecords()).toHaveLength(0);

        await bridge.shutdown();
        await customLoggerProvider.shutdown();
      } finally {
        otelLogs.setGlobalLoggerProvider(loggerProvider);
      }
    });

    it('should flush the custom provider, not the global', async () => {
      const customProvider = new BasicTracerProvider();
      let flushed = false;
      const originalFlush = customProvider.forceFlush.bind(customProvider);
      customProvider.forceFlush = async () => {
        flushed = true;
        return originalFlush();
      };

      const bridge = new OtelBridge({ tracerProvider: customProvider });
      await bridge.flush();

      expect(flushed).toBe(true);

      await bridge.shutdown();
      await customProvider.shutdown();
    });

    it('should use both custom providers simultaneously with trace correlation', async () => {
      trace.disable();
      otelLogs.disable();
      try {
        const customTracerProvider = new BasicTracerProvider();
        const customLogExporter = new InMemoryLogRecordExporter();
        const customLoggerProvider = new LoggerProvider({
          processors: [new SimpleLogRecordProcessor({ exporter: customLogExporter })],
        });

        const bridge = new OtelBridge({ tracerProvider: customTracerProvider, loggerProvider: customLoggerProvider });

        const ids = bridge.createSpan({
          type: SpanType.AGENT_RUN,
          name: 'both-providers-test',
          attributes: { agentId: 'test' },
        } as CreateSpanOptions<SpanType.AGENT_RUN>);

        expect(ids).toBeDefined();

        await bridge.onLogEvent({
          type: 'log',
          log: {
            logId: 'both-log-1',
            timestamp: new Date(),
            level: 'info',
            message: 'both-test',
            traceId: ids?.traceId,
            spanId: ids?.spanId,
          },
        });

        const logs = customLogExporter.getFinishedLogRecords();
        expect(logs).toHaveLength(1);
        expect(logs[0]?.spanContext?.traceId).toBe(ids?.traceId);
        expect(logs[0]?.spanContext?.spanId).toBe(ids?.spanId);

        await bridge.shutdown();
        await customTracerProvider.shutdown();
        await customLoggerProvider.shutdown();
      } finally {
        trace.setGlobalTracerProvider(tracerProvider);
        otelLogs.setGlobalLoggerProvider(loggerProvider);
      }
    });

    it('should export span attributes correctly through custom provider', async () => {
      trace.disable();
      try {
        const spanExporter = new InMemorySpanExporter();
        const customProvider = new BasicTracerProvider({
          spanProcessors: [new SimpleSpanProcessor(spanExporter)],
        });

        const bridge = new OtelBridge({ tracerProvider: customProvider });
        bridge.init({ config: { serviceName: 'attr-test' } });

        const ids = bridge.createSpan({
          type: SpanType.AGENT_RUN,
          name: 'attr-test-agent',
          attributes: { agentId: 'attr-test' },
        } as CreateSpanOptions<SpanType.AGENT_RUN>);

        expect(ids).toBeDefined();

        await bridge.exportTracingEvent({
          type: TracingEventType.SPAN_ENDED,
          exportedSpan: {
            id: ids!.spanId,
            traceId: ids!.traceId,
            parentSpanId: ids!.parentSpanId,
            type: SpanType.AGENT_RUN,
            name: 'attr-test-agent',
            startTime: new Date(),
            endTime: new Date(),
            isRootSpan: true,
            attributes: { agentId: 'attr-test' },
          } as any,
        });

        const spans = spanExporter.getFinishedSpans();
        expect(spans.length).toBe(1);
        expect(spans[0]!.spanContext().spanId).toBe(ids!.spanId);

        await bridge.shutdown();
        await customProvider.shutdown();
      } finally {
        trace.setGlobalTracerProvider(tracerProvider);
      }
    });
  });

  it('keeps list-valued attributes such as stop sequences on the OpenTelemetry span', async () => {
    trace.disable();
    try {
      const spanExporter = new InMemorySpanExporter();
      const customProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] });
      const bridge = new OtelBridge({ tracerProvider: customProvider });
      bridge.init({ config: { serviceName: 'array-attrs' } });
      const attributes = { model: 'gpt-4o', finishReason: 'stop', parameters: { stopSequences: ['END'] } };
      const ids = bridge.createSpan({
        type: SpanType.MODEL_INFERENCE,
        name: 'llm',
        attributes,
      } as CreateSpanOptions<SpanType.MODEL_INFERENCE>);

      await bridge.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: {
          id: ids!.spanId,
          traceId: ids!.traceId,
          type: SpanType.MODEL_INFERENCE,
          name: 'llm',
          startTime: new Date(),
          endTime: new Date(),
          isRootSpan: true,
          attributes,
        } as any,
      });

      const [span] = spanExporter.getFinishedSpans();
      expect(span!.attributes['gen_ai.request.stop_sequences']).toEqual(['END']);
      expect(span!.attributes['gen_ai.response.finish_reasons']).toEqual(['stop']);

      await bridge.shutdown();
      await customProvider.shutdown();
    } finally {
      trace.setGlobalTracerProvider(tracerProvider);
    }
  });

  describe('span map cleanup', () => {
    const mapSize = (bridge: OtelBridge) => bridge['otelSpanMap'].size;

    const makeInstance = (bridge: OtelBridge, config: Record<string, unknown> = {}) =>
      new DefaultObservabilityInstance({
        serviceName: 'map-cleanup',
        name: 'map-cleanup-instance',
        sampling: { type: SamplingStrategyType.ALWAYS },
        bridge,
        ...config,
      } as any);

    const runWorkflow = (tracing: DefaultObservabilityInstance, steps = 5) => {
      const run = tracing.startSpan({
        type: SpanType.WORKFLOW_RUN,
        name: 'workflow',
        attributes: { workflowId: 'wf-1' },
        tracingPolicy: { internal: InternalSpans.NONE },
      })!;

      for (let i = 0; i < steps; i++) {
        const step = run.createChildSpan({
          type: SpanType.WORKFLOW_STEP,
          name: `step-${i}`,
          attributes: { stepId: `step-${i}` },
          tracingPolicy: { internal: InternalSpans.NONE },
        });
        step.end();
      }

      run.end();
    };

    it('does not retain entries for exported spans', async () => {
      const bridge = new OtelBridge();
      const tracing = makeInstance(bridge);

      for (let run = 0; run < 4; run++) runWorkflow(tracing);
      await tracing.flush();

      expect(mapSize(bridge)).toBe(0);
      await bridge.shutdown();
    });

    it('does not retain entries for spans dropped by excludeSpanTypes', async () => {
      const bridge = new OtelBridge();
      const tracing = makeInstance(bridge, { excludeSpanTypes: [SpanType.WORKFLOW_STEP] });

      for (let run = 0; run < 4; run++) runWorkflow(tracing);
      await tracing.flush();

      expect(mapSize(bridge)).toBe(0);
      await bridge.shutdown();
    });

    it('does not retain entries for spans dropped by spanFilter', async () => {
      const bridge = new OtelBridge();
      const tracing = makeInstance(bridge, {
        spanFilter: (span: { type: SpanType }) => span.type !== SpanType.WORKFLOW_STEP,
      });

      for (let run = 0; run < 4; run++) runWorkflow(tracing);
      await tracing.flush();

      expect(mapSize(bridge)).toBe(0);
      await bridge.shutdown();
    });

    it('does not retain entries for spans dropped by an output processor', async () => {
      const bridge = new OtelBridge();
      const tracing = makeInstance(bridge, {
        spanOutputProcessors: [
          {
            name: 'drop-steps',
            process: (span: { type: SpanType }) => (span.type === SpanType.WORKFLOW_STEP ? undefined : span),
            shutdown: async () => {},
          },
        ],
      });

      for (let run = 0; run < 4; run++) runWorkflow(tracing);
      await tracing.flush();

      expect(mapSize(bridge)).toBe(0);
      await bridge.shutdown();
    });
  });
});
