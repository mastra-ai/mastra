/**
 * Observational memory saves the previous step's messages inside `memory: recall`. That save is its own
 * `memory: save` span under recall, in the same trace, and recall records where its time went in
 * `metadata.phasesMs`. Runs a real agent, real `Memory` with observational memory over in-memory
 * storage, and a real `Observability` with `TestExporter`, on the default and the evented agent.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { SpanType } from '@mastra/core/observability';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Observability } from './default';
import { TestExporter } from './exporters';

/** Each record read takes this long, so repeated record refreshes in one step are measurable. */
const RECORD_READ_MS = 40;

function stream(parts: any[]) {
  return {
    stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts]),
    rawCall: { rawPrompt: null, rawSettings: {} },
    warnings: [],
  };
}

/** Calls `lookup` once, then answers. */
function actorModel() {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) =>
      stream(
        prompt.some(message => message.role === 'tool')
          ? [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'Done.' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
            ]
          : [
              {
                type: 'tool-call',
                toolCallType: 'function',
                toolCallId: 'call-1',
                toolName: 'lookup',
                input: '{}',
                providerExecuted: false,
              },
              {
                type: 'finish',
                finishReason: 'tool-calls',
                usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              },
            ],
      ),
  });
}

function observerModel() {
  const text = `<observations>
## January 28, 2026

### Thread: om-tracing
- User asked for a lookup
</observations>
<current-task>Look it up</current-task>`;
  return new MockLanguageModelV2({
    doStream: async () =>
      stream([
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: text },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 50, outputTokens: 50, totalTokens: 100 } },
      ]),
  });
}

const idOf = (span: any) => span.id ?? span.spanId;
const byStart = (spans: any[]) => [...spans].sort((a, b) => +new Date(a.startTime) - +new Date(b.startTime));

describe.each(['default', 'evented'] as const)('observational memory spans (%s agent, real exporter)', variant => {
  const hosts: Mastra[] = [];
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map(host => host.shutdown()));
  });

  it('shows each step save as a `memory: save` child of that step recall, and the time of each recall phase', async () => {
    const exporter = new TestExporter();
    const storage = new InMemoryStore();
    const memoryStore = (await storage.getStore('memory'))!;
    const readRecord = memoryStore.getObservationalMemory.bind(memoryStore);
    memoryStore.getObservationalMemory = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, RECORD_READ_MS));
      return readRecord(...args);
    };
    const memory = new Memory({
      storage,
      options: {
        observationalMemory: {
          scope: 'thread',
          // The first step's prompt is over the threshold, so step 0 observes, saving first.
          observation: { model: observerModel(), messageTokens: 50, bufferTokens: false },
          reflection: { model: observerModel(), observationTokens: 50_000 },
        },
      },
    });
    const agent = new Agent({
      id: 'om',
      name: 'om',
      instructions: 'use the tool',
      model: actorModel(),
      memory,
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Look it up',
          inputSchema: z.object({}),
          execute: async () => ({ found: true }),
        }),
      },
      ...(variant === 'evented' ? { durable: { executionEngine: 'evented' as const } } : {}),
    });
    const mastra = new Mastra({
      agents: { om: agent },
      storage,
      logger: false,
      observability: new Observability({
        configs: { test: { serviceName: 'om-tracing-it', exporters: [exporter] } },
      }),
    });
    hosts.push(mastra);
    if (variant === 'evented') await mastra.startWorkers();

    const output = await mastra.getAgent('om').stream('Please look this up for me. '.repeat(40), {
      memory: { thread: 'om-tracing', resource: 'user-1' },
      maxSteps: 3,
    });
    expect(await output.text).toBe('Done.');
    await new Promise(resolve => setTimeout(resolve, 200));

    const operations = exporter.getSpansByType(SpanType.MEMORY_OPERATION) as any[];
    const recalls = byStart(operations.filter(span => span.name === 'memory: recall'));
    expect(recalls).toHaveLength(2);
    const savesUnder = (recall: any) =>
      operations.filter(span => span.name === 'memory: save' && span.parentSpanId === idOf(recall));

    // Step 0 saves the prompt before it observes it. It seals nothing: the newest observed message is the
    // user's.
    const [step0, step1] = recalls;
    expect(savesUnder(step0)).toHaveLength(1);
    // Step 1 saves what step 0 produced.
    expect(savesUnder(step1)).toHaveLength(1);
    for (const save of [...savesUnder(step0), ...savesUnder(step1)]) {
      expect(save.traceId).toBe(step0.traceId);
      expect(Object.keys(save.metadata.phasesMs)).toEqual(
        expect.arrayContaining(['mutationChecks', 'write', 'validate']),
      );
    }

    const phases0 = step0.metadata.phasesMs as Record<string, number>;
    const phases1 = step1.metadata.phasesMs as Record<string, number>;
    expect(Object.keys(phases0)).toEqual(expect.arrayContaining(['turnStart', 'save', 'observe', 'refreshRecord']));
    expect(Object.keys(phases1)).toEqual(expect.arrayContaining(['save', 'status', 'buildSystemMessages']));
    // Only the step that starts the turn loads it.
    expect(phases1).not.toHaveProperty('turnStart');
    // Step 0 refreshes the record after reflecting and again after observing: the two reads add up.
    expect(phases0.refreshRecord).toBeGreaterThanOrEqual(2 * RECORD_READ_MS - 4);
    for (const phases of [phases0, phases1]) {
      for (const ms of Object.values(phases)) expect(ms).toBeGreaterThanOrEqual(0);
    }
  });
});
