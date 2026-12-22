/**
 * Observational memory saves the previous step's messages inside `memory: recall`. That save is its own
 * `memory: save` span under recall, in the same trace, and recall records where its time went in
 * `metadata.phasesMs`. Runs a real agent, real `Memory` with observational memory over in-memory
 * storage, and a real `Observability` with `TestExporter`, on the default and the evented agent.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { SpanType, createObservabilityContext } from '@mastra/core/observability';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Observability } from './default';
import { waitForEndedSpans } from './ended-spans.test-utils';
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

/**
 * Calls `lookup` `toolCalls` times, one call per step, then answers. Counts its own calls: observational
 * memory removes observed tool results from the prompt.
 */
function actorModel(toolCalls = 1) {
  let calls = 0;
  return new MockLanguageModelV2({
    doStream: async () =>
      stream(
        calls++ >= toolCalls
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
                toolCallId: `call-${calls}`,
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

/**
 * Waits until the `om` agent's run span has ended and every span started so far has its end event. Each
 * step's recall and saves end before the run does, and their phases arrive only with their end events.
 */
const waitForAgentRunEnded = (exporter: TestExporter) =>
  waitForEndedSpans(
    exporter,
    () => exporter.getSpansByType(SpanType.AGENT_RUN).some(span => span.name === "agent run: 'om'"),
    "the ended run of agent 'om' and the end of every memory span",
  );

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
    await waitForAgentRunEnded(exporter);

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

  /** Runs the agent over observational memory and returns the exported memory spans. */
  async function run(options: {
    observation: Record<string, unknown>;
    observer?: MockLanguageModelV2;
    toolCalls?: number;
    /** Added to every message write, so the time a save takes is measurable. */
    writeMs?: number;
  }) {
    const exporter = new TestExporter();
    const storage = new InMemoryStore();
    const memoryStore = (await storage.getStore('memory'))!;
    if (options.writeMs) {
      const write = memoryStore.saveMessages.bind(memoryStore);
      memoryStore.saveMessages = async (...args) => {
        await new Promise(resolve => setTimeout(resolve, options.writeMs));
        return write(...args);
      };
    }
    const memory = new Memory({
      storage,
      options: {
        observationalMemory: {
          scope: 'thread',
          observation: { model: options.observer ?? observerModel(), ...options.observation },
          reflection: { model: observerModel(), observationTokens: 50_000 },
        },
      },
    });
    const mastra = new Mastra({
      agents: {
        om: new Agent({
          id: 'om',
          name: 'om',
          instructions: 'use the tool',
          model: actorModel(options.toolCalls),
          memory,
          tools: {
            lookup: createTool({
              id: 'lookup',
              description: 'Look it up',
              inputSchema: z.object({}),
              execute: async () => ({ found: 'a long finding to read through. '.repeat(12) }),
            }),
          },
          ...(variant === 'evented' ? { durable: { executionEngine: 'evented' as const } } : {}),
        }),
      },
      storage,
      logger: false,
      observability: new Observability({
        configs: { test: { serviceName: 'om-tracing-it', exporters: [exporter] } },
      }),
    });
    hosts.push(mastra);
    if (variant === 'evented') await mastra.startWorkers();

    // Buffering keeps per-thread boundaries for the process, so each run gets its own thread.
    const output = await mastra.getAgent('om').stream('Please look this up for me.', {
      memory: { thread: `om-tracing-${crypto.randomUUID()}`, resource: 'user-1' },
      maxSteps: (options.toolCalls ?? 1) + 2,
    });
    const text = await output.text.catch(() => undefined);
    await waitForAgentRunEnded(exporter);
    const operations = exporter.getSpansByType(SpanType.MEMORY_OPERATION) as any[];
    return {
      text,
      operations,
      recalls: byStart(operations.filter(span => span.name === 'memory: recall')),
      savesUnder: (recall: any) =>
        operations.filter(span => span.name === 'memory: save' && span.parentSpanId === idOf(recall)),
    };
  }

  const duration = (span: any) => +new Date(span.endTime) - +new Date(span.startTime);

  // With buffering on, each step after the first crosses a buffer interval here: it seals the messages it
  // buffers and saves them through `Memory.persistMessages`, which writes no vectors. Sealed messages are
  // then left out of the step's own save, so that seal save is the step's only save.
  it('shows the buffer seal save as a `memory: save` child of that step recall', async () => {
    const { text, recalls, savesUnder } = await run({
      observation: { messageTokens: 100_000, bufferTokens: 60 },
      toolCalls: 3,
    });
    expect(text).toBe('Done.');

    expect(recalls).toHaveLength(4);
    for (const recall of recalls.slice(1)) {
      const saves = savesUnder(recall);
      expect(saves).toHaveLength(1);
      expect(saves[0].traceId).toBe(recall.traceId);
      expect(Object.keys(saves[0].metadata.phasesMs).sort()).toEqual(['mutationChecks', 'validate', 'write']);
      expect(recall.metadata.phasesMs).not.toHaveProperty('observe');
    }
  });

  // A synchronous observation seals the newest observed reply and saves it. That save is a `memory: save`
  // child of the step's recall, and its time counts under `save`, not also under `observe`.
  it('shows the observation seal save under recall and counts it once', async () => {
    const writeMs = 30;
    const { text, recalls, savesUnder } = await run({
      observation: { messageTokens: 150, bufferTokens: false },
      toolCalls: 3,
      writeMs,
    });
    expect(text).toBe('Done.');

    // A step that observes after step 0 saves the previous step's output, then the sealed reply.
    const sealing = recalls.filter(
      (recall, index) => index > 0 && 'observe' in recall.metadata.phasesMs && savesUnder(recall).length === 2,
    );
    expect(sealing.length).toBeGreaterThan(0);
    for (const recall of sealing) {
      for (const save of savesUnder(recall)) expect(save.traceId).toBe(recall.traceId);
      const phases = recall.metadata.phasesMs as Record<string, number>;
      expect(phases.save).toBeGreaterThanOrEqual(2 * writeMs - 4);
      expect(phases.observe + phases.save).toBeLessThanOrEqual(duration(recall) + 2);
    }
  });

  // An observation that fails stops the step. Its recall span still says where the time went.
  it('records the phases of a step whose preparation fails', async () => {
    const failingObserver = new MockLanguageModelV2({
      doStream: async () => {
        throw new Error('observer unreachable');
      },
    });
    const { recalls } = await run({
      observation: { messageTokens: 1, bufferTokens: false },
      observer: failingObserver,
    });

    const failed = recalls.find(recall => recall.errorInfo);
    expect(failed).toBeDefined();
    expect(Object.keys(failed.metadata.phasesMs)).toEqual(expect.arrayContaining(['turnStart', 'observe']));
  });
});

// A save that is slow and then fails is the one someone needs to diagnose: its span keeps the time of
// each part, the failing write included, and the store's own error is what the caller gets.
describe('memory: save on a failing write (real exporter)', () => {
  const WRITE_MS = 60;

  // A thread without branches is saved through the path outside the branch tree; a thread with a branch
  // takes the general path, under the branch-tree locks. Both time the same parts.
  it.each([
    ['saveMessages', 'step save', false],
    ['persistMessages', 'buffer-seal save', false],
    ['saveMessages', 'step save', true],
    ['persistMessages', 'buffer-seal save', true],
  ] as const)('%s (%s, thread with a branch: %s) records the failing write time', async (method, _site, branched) => {
    const exporter = new TestExporter();
    const storage = new InMemoryStore();
    const memoryStore = (await storage.getStore('memory'))!;
    const storeError = new Error('write timed out');
    const failWrites = () => {
      memoryStore.saveMessages = async () => {
        await new Promise(resolve => setTimeout(resolve, WRITE_MS));
        throw storeError;
      };
    };
    const memory = new Memory({ storage });
    const mastra = new Mastra({
      storage,
      logger: false,
      observability: new Observability({
        configs: { test: { serviceName: 'om-tracing-it', exporters: [exporter] } },
      }),
    });
    const threadId = `failing-save-${crypto.randomUUID()}`;
    await memory.saveThread({
      thread: {
        id: threadId,
        resourceId: 'user-1',
        title: 'Failing save',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    if (branched) {
      const first = {
        id: `first-${crypto.randomUUID()}`,
        role: 'user' as const,
        type: 'text' as const,
        threadId,
        resourceId: 'user-1',
        createdAt: new Date(Date.now() - 1_000),
        content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'First.' }] },
      };
      await memory.saveMessages({ messages: [first] });
      await memory.branchThread({ threadId, branchPointMessageId: first.id });
    }
    failWrites();
    const parent = mastra.observability.getDefaultInstance()!.startSpan({
      type: SpanType.AGENT_RUN,
      name: 'agent run',
      attributes: {},
    });
    const observabilityContext = createObservabilityContext({ currentSpan: parent });
    const message = {
      id: `message-${crypto.randomUUID()}`,
      role: 'user' as const,
      type: 'text' as const,
      threadId,
      resourceId: 'user-1',
      createdAt: new Date(),
      content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'Remember this.' }] },
    };

    const save =
      method === 'saveMessages'
        ? memory.saveMessages({ messages: [message], observabilityContext })
        : memory.persistMessages([message], [], observabilityContext);
    await expect(save).rejects.toBe(storeError);
    parent.end();
    await waitForEndedSpans(
      exporter,
      () => exporter.getSpansByType(SpanType.MEMORY_OPERATION).some(operation => operation.name === 'memory: save'),
      'the ended `memory: save` span',
    );
    await mastra.shutdown();

    const [span] = (exporter.getSpansByType(SpanType.MEMORY_OPERATION) as any[]).filter(
      operation => operation.name === 'memory: save',
    );
    expect(span.parentSpanId).toBe(parent.id);
    expect(span.errorInfo?.message).toBe('write timed out');
    expect(span.metadata.phasesMs.write).toBeGreaterThanOrEqual(WRITE_MS - 2);
    expect(span.metadata.phasesMs.mutationChecks).toBeGreaterThanOrEqual(0);
  });
});
