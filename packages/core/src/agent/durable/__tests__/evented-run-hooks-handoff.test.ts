/**
 * COR-1727: an evented run's later steps can run on a process that did not start it. Run hooks on
 * the Agent and on Mastra report each step from the process that ran it, once.
 *
 * Two Mastra instances share one storage and one pubsub. A starts the run and reads its stream; to
 * hand the rest of the run to B, A stops its workers while its first model step is still running.
 */
import { APICallError } from '@ai-sdk/provider-v5';
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryServerCache } from '../../../cache';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { RunHooks } from '../../run-hooks';
import type { AgentConfig } from '../../types';

/**
 * Every step calls `note`; the first is held open until `hold` resolves. With `failAfterFirst`,
 * every later step fails with a 400 instead.
 */
function model(gate: { entered: () => void; hold?: Promise<void> }, { failAfterFirst }: { failAfterFirst: boolean }) {
  let call = 0;
  const llm = new MockLanguageModelV2({
    doStream: async () => {
      call++;
      if (call > 1 && failAfterFirst) {
        throw new APICallError({
          message: 'Invalid request',
          url: 'https://provider.test/v1/chat',
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        });
      }
      if (call === 1) {
        gate.entered();
        await gate.hold;
      }
      const parts: LanguageModelV2StreamPart[] = [
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: `r-${call}`, modelId: 'mock', timestamp: new Date(0) },
        { type: 'tool-call', toolCallId: `call-${call}`, toolName: 'note', input: JSON.stringify({ text: 'hi' }) },
        { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ];
      return { stream: convertArrayToReadableStream(parts), rawCall: { rawPrompt: null, rawSettings: {} } };
    },
  });
  return llm as unknown as LanguageModelV2;
}

const titleModel = new MockLanguageModelV2({
  doGenerate: async () => ({
    content: [{ type: 'text', text: 'Note Title' }],
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    warnings: [],
    rawCall: { rawPrompt: null, rawSettings: {} },
  }),
});

type Logged = { entry: string; event: any };

const recording =
  (log: Logged[]) =>
  (level: string, process: string): RunHooks => {
    const record = (hook: keyof RunHooks) => (event: any) => {
      log.push({ entry: `${level}:${hook}@${process}`, event });
    };
    return {
      onStepFinish: record('onStepFinish'),
      onFinish: record('onFinish'),
      onError: record('onError'),
      onSuspend: record('onSuspend'),
      onTitleGenerated: record('onTitleGenerated'),
    };
  };

describe('run hooks of an evented run whose later steps run on a process that did not start it', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
    vi.restoreAllMocks();
  });

  async function run({
    handOff,
    failAfterFirst,
    log,
    memory,
    outputProcessors,
    streamOptions,
  }: {
    handOff: boolean;
    failAfterFirst: boolean;
    log: Logged[];
    memory?: AgentConfig['memory'];
    outputProcessors?: AgentConfig['outputProcessors'];
    streamOptions: Record<string, unknown>;
  }) {
    const hooks = recording(log);
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    // Processes that run one evented run's steps share its run log, as Mastra requires of them.
    const cache = new InMemoryServerCache();
    let release!: () => void;
    let entered!: () => void;
    const modelStarted = new Promise<void>(resolve => (entered = resolve));
    const llm = model(
      { entered, hold: handOff ? new Promise<void>(resolve => (release = resolve)) : undefined },
      { failAfterFirst },
    );
    const instance = (process: string) => {
      const agent = new Agent({
        id: 'hooks-agent',
        name: 'Hooks agent',
        instructions: 'Take a note.',
        model: llm,
        tools: {
          note: createTool({
            id: 'note',
            description: 'Take a note',
            inputSchema: z.object({ text: z.string() }),
            execute: async ({ text }) => ({ noted: text }),
          }),
        },
        memory,
        outputProcessors,
        runHooks: hooks('agent', process),
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({
        agents: { 'hooks-agent': agent },
        storage,
        pubsub,
        cache,
        logger: false,
        runHooks: hooks('mastra', process),
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const a = instance('A');
    await a.startWorkers();
    if (handOff) await instance('B').startWorkers();

    const output = await a.getAgent('hooks-agent').stream('Take a note.', streamOptions);
    const chunks: any[] = [];
    const read = (async () => {
      for await (const chunk of output.fullStream) chunks.push(chunk);
    })();
    if (handOff) {
      await modelStarted;
      // A stops consuming workflow events before its model step publishes the tool step.
      const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
      const stopped = a.stopWorkers({ drainTimeout: 10_000 });
      await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
      release();
      await stopped;
    }
    await read;
    return { chunks, runId: output.runId };
  }

  it.each([
    { handOff: false, host: 'A' },
    { handOff: true, host: 'B' },
  ])('report each step once, from the process that ran it (hand off: $handOff)', async ({ handOff, host }) => {
    const log: Logged[] = [];
    // Both processes share the memory's storage, as servers share one database.
    const memory = new MockMemory({
      options: { generateTitle: { model: titleModel as unknown as LanguageModelV2, emitEvent: true } },
    });

    const { chunks, runId } = await run({
      handOff,
      failAfterFirst: false,
      log,
      memory,
      streamOptions: {
        maxSteps: 2,
        memory: { thread: 'thread-hooks', resource: 'user-1' },
        requestContext: new RequestContext([['tenant', 'acme']]),
      },
    });

    await vi.waitFor(() => expect(log.map(({ entry }) => entry)).toContain(`agent:onFinish@${host}`));
    // The title is saved alongside the finish, so its hooks may run on either side of onFinish.
    const reports = log.filter(({ entry }) => !entry.includes('onTitleGenerated'));
    expect(reports.map(({ entry }) => entry)).toEqual([
      `mastra:onStepFinish@${host}`,
      `agent:onStepFinish@${host}`,
      `mastra:onStepFinish@${host}`,
      `agent:onStepFinish@${host}`,
      `mastra:onFinish@${host}`,
      `agent:onFinish@${host}`,
    ]);
    expect(reports.map(({ event }) => event.eventId)).toEqual([
      `${runId}:step:1`,
      `${runId}:step:1`,
      `${runId}:step:2`,
      `${runId}:step:2`,
      `${runId}:finish`,
      `${runId}:finish`,
    ]);
    expect(reports.map(({ event }) => event.totalUsage.totalTokens)).toEqual([2, 2, 4, 4, 4, 4]);
    expect(reports[2]!.event).toMatchObject({
      finishReason: 'tool-calls',
      toolCalls: [{ toolCallId: 'call-2', toolName: 'note', args: { text: 'hi' } }],
      toolResults: [{ toolCallId: 'call-2', toolName: 'note', result: { noted: 'hi' } }],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    for (const { event } of log) {
      expect(event).toMatchObject({ runId, agentId: 'hooks-agent', threadId: 'thread-hooks', resourceId: 'user-1' });
      expect(event.requestContext.get('tenant')).toBe('acme');
    }

    await vi.waitFor(() =>
      expect(log.filter(({ entry }) => entry.includes('onTitleGenerated')).map(({ entry }) => entry)).toEqual([
        `mastra:onTitleGenerated@${host}`,
        `agent:onTitleGenerated@${host}`,
      ]),
    );
    expect(log.find(({ entry }) => entry.includes('onTitleGenerated'))!.event).toMatchObject({
      eventId: `${runId}:title`,
      title: 'Note Title',
    });
    // The stream that started the run still gets the title, whichever process generated it.
    expect(chunks.find(chunk => chunk.type === 'data-thread-title')?.data).toEqual({
      threadId: 'thread-hooks',
      title: 'Note Title',
    });
  });

  it("report a suspension once it is saved, with the run's request context", async () => {
    const storage = new InMemoryStore();
    const statuses: unknown[] = [];
    let call = 0;
    const llm = new MockLanguageModelV2({
      doStream: async () => {
        call++;
        const parts: LanguageModelV2StreamPart[] = [
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `r-${call}`, modelId: 'mock', timestamp: new Date(0) },
          ...(call === 1
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'call-1',
                  toolName: 'note',
                  input: JSON.stringify({ text: 'hi' }),
                } as const,
              ]
            : [
                { type: 'text-start', id: 't' } as const,
                { type: 'text-delta', id: 't', delta: 'Noted.' } as const,
                { type: 'text-end', id: 't' } as const,
              ]),
          {
            type: 'finish',
            finishReason: call === 1 ? 'tool-calls' : 'stop',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ];
        return { stream: convertArrayToReadableStream(parts), rawCall: { rawPrompt: null, rawSettings: {} } };
      },
    });
    const agent = new Agent({
      id: 'hooks-agent',
      name: 'Hooks agent',
      instructions: 'Take a note.',
      model: llm as unknown as LanguageModelV2,
      tools: {
        note: createTool({
          id: 'note',
          description: 'Take a note',
          inputSchema: z.object({ text: z.string() }),
          requireApproval: true,
          execute: async ({ text }) => ({ noted: text }),
        }),
      },
      runHooks: {
        onSuspend: async ({ runId, requestContext }) => {
          const run = await (await storage.getStore('workflows'))!.getWorkflowRunById({ runId });
          const snapshot = typeof run?.snapshot === 'string' ? JSON.parse(run.snapshot) : run?.snapshot;
          statuses.push(`${snapshot?.status}:${requestContext.get('tenant')}`);
        },
      },
      durable: { executionEngine: 'evented' },
    });
    const mastra = new Mastra({
      agents: { 'hooks-agent': agent },
      storage,
      pubsub: new EventEmitterPubSub(),
      cache: new InMemoryServerCache(),
      logger: false,
    });
    cleanup.push(() => mastra.shutdown());
    await mastra.startWorkers();

    const requestContext = new RequestContext([['tenant', 'acme']]);
    const output = await mastra.getAgent('hooks-agent').stream('Take a note.', { requestContext });
    for await (const chunk of output.fullStream) if (chunk.type === 'tool-call-approval') break;
    await vi.waitFor(() => expect(statuses).toEqual(['suspended:acme']));

    const resumed = await mastra.getAgent('hooks-agent').approveToolCall({ runId: output.runId, toolCallId: 'call-1' });
    expect(await resumed.text).toBe('Noted.');
  });

  it('report a step that fails on the other process once, from that process', async () => {
    const log: Logged[] = [];

    const { chunks, runId } = await run({ handOff: true, failAfterFirst: true, log, streamOptions: {} });

    expect(chunks.some(chunk => chunk.type === 'error')).toBe(true);
    expect(log.map(({ entry }) => entry)).toEqual([
      'mastra:onStepFinish@B',
      'agent:onStepFinish@B',
      'mastra:onError@B',
      'agent:onError@B',
    ]);
    expect(log[3]!.event).toMatchObject({
      eventId: `${runId}:error`,
      error: { name: 'AI_APICallError', message: 'Invalid request' },
      totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
  });

  it.each([
    { handOff: false, host: 'A' },
    { handOff: true, host: 'B' },
  ])(
    "report the run's whole usage when an output processor fails it on a tool result (hand off: $handOff)",
    async ({ handOff, host }) => {
      const log: Logged[] = [];

      const { chunks, runId } = await run({
        handOff,
        failAfterFirst: false,
        log,
        outputProcessors: [
          {
            id: 'reject-second-note',
            processOutputStream: async ({ part }) => {
              if (part.type === 'tool-result' && part.payload.toolCallId === 'call-2') {
                throw new Error('Second note rejected');
              }
              return part;
            },
          },
        ],
        streamOptions: { maxSteps: 3 },
      });

      expect(chunks.some(chunk => chunk.type === 'error')).toBe(true);
      await vi.waitFor(() => expect(log.map(({ entry }) => entry)).toContain('agent:onError@A'));
      // The process that started the run settles it, though B ran the failed step after a hand-off.
      expect(log.map(({ entry }) => entry)).toEqual([
        `mastra:onStepFinish@${host}`,
        `agent:onStepFinish@${host}`,
        'mastra:onError@A',
        'agent:onError@A',
      ]);
      expect(log[3]!.event).toMatchObject({
        eventId: `${runId}:error`,
        totalUsage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
      });
      expect(JSON.stringify(chunks)).not.toContain('mastraRunUsage');
    },
  );
});
