import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import type { AnyExportedSpan, ObservabilityExporter, TracingEvent } from '@mastra/core/observability';
import { MockStore } from '@mastra/core/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Observability } from './default';

class EndedSpans implements ObservabilityExporter {
  name = 'ended-spans';
  spans: AnyExportedSpan[] = [];
  async exportTracingEvent(event: TracingEvent) {
    if (event.type === TracingEventType.SPAN_ENDED) this.spans.push(event.exportedSpan);
  }
  async flush() {}
  async shutdown() {}
}

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function textModel(modelId: string, text: string) {
  return new MockLanguageModelV2({
    modelId,
    doGenerate: async () => ({ content: [{ type: 'text', text }], finishReason: 'stop', usage, warnings: [] }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: 'stop', usage },
      ]),
    }),
  });
}

let observability: Observability | undefined;

afterEach(async () => {
  await observability?.shutdown();
  observability = undefined;
});

describe('prompt suggestion tracing', () => {
  it.each([
    ['an agent', undefined],
    ['a durable agent', true as const],
  ])("records the suggestion's model call and its cost in the trace of %s run", async (_, durable) => {
    const exporter = new EndedSpans();
    observability = new Observability({ configs: { test: { serviceName: 'suggestions', exporters: [exporter] } } });
    const agent = new Agent({
      id: 'planner',
      name: 'Planner',
      instructions: 'You plan trips.',
      model: textModel('main-model', 'Do you want the 2-day or the 3-day itinerary?'),
      memory: new MockMemory(),
      defaultOptions: { suggestNextPrompt: { model: textModel('suggestion-model', 'The 3-day one') } },
      ...(durable ? { durable } : {}),
    });
    const mastra = new Mastra({ storage: new MockStore(), observability, agents: { agent }, logger: false });

    const output = await mastra
      .getAgent('agent')
      .stream('Plan a weekend in Lisbon.', { memory: { thread: 'trip', resource: 'traveller' } });
    await output.consumeStream();

    const suggestionCall = () =>
      exporter.spans.find(
        span => span.type === SpanType.MODEL_GENERATION && JSON.stringify(span).includes('suggestion-model'),
      );
    await vi.waitFor(() => expect(suggestionCall()).toBeDefined(), { timeout: 5_000 });

    const run = exporter.spans.find(span => span.type === SpanType.AGENT_RUN);
    expect(run).toBeDefined();
    expect(suggestionCall()!.traceId).toBe(run!.traceId);
    expect(suggestionCall()!.attributes).toMatchObject({ usage: { inputTokens: 1, outputTokens: 1 } });
  });
});
