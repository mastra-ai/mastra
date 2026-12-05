/**
 * COR-1694: gaps found while auditing durable run state under split mode, that
 * need a hand-built layout the AIMock harness does not drive. Shape follows
 * evented-processor-tool-split.test.ts (two Mastra instances share one storage
 * and one pubsub; a worker stops taking steps while its gated model step runs).
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ChatChannelRenderContext } from '../../../channels/output-processor';
import { ChannelReplyModeProcessor } from '../../../channels/reply-mode';
import { ChannelReplyStreamProcessor, REPLY_TOOL_NAME, createChannelReplyTool } from '../../../channels/reply-tool';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { Processor } from '../../../processors';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { AgentConfig } from '../../types';

type Call = { id: string; toolName: string; text: string };

/** First step: the given tool calls; second step: plain text. The first step waits for `hold`. */
function model(calls: Call[], gate: { entered: () => void; hold: Promise<void> }) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      call++;
      if (call === 1) {
        gate.entered();
        await gate.hold;
      }
      const parts: LanguageModelV2StreamPart[] =
        call === 1
          ? calls.flatMap(({ id, toolName, text }): LanguageModelV2StreamPart[] => {
              const input = JSON.stringify({ text });
              return [
                { type: 'tool-input-start', id, toolName },
                { type: 'tool-input-delta', id, delta: input },
                { type: 'tool-input-end', id },
                { type: 'tool-call', toolCallId: id, toolName, input },
              ];
            })
          : [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'All done.' },
              { type: 'text-end', id: 't' },
            ];
      return {
        stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `r-${call}`, modelId: 'mock', timestamp: new Date(0) },
          ...parts,
          {
            type: 'finish',
            finishReason: call === 1 ? 'tool-calls' : 'stop',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  }) as unknown as LanguageModelV2;
}

type Build = (host: string) => Pick<AgentConfig, 'tools' | 'inputProcessors' | 'outputProcessors'>;

describe('evented run state gaps under split mode', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  /**
   * `starter` starts the run and reads its stream. `first` runs the gated first
   * model step, then stops taking steps; `rest` starts and runs the remaining steps.
   */
  async function run(build: Build, calls: Call[], layout: { starter: string; first: string; rest: string }) {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    let release!: () => void;
    let entered!: () => void;
    const modelStarted = new Promise<void>(resolve => (entered = resolve));
    const llm = model(calls, { entered, hold: new Promise<void>(resolve => (release = resolve)) });
    const instances = new Map<string, Mastra>();
    const instance = (host: string) => {
      const agent = new Agent({
        id: 'split-agent',
        name: 'Split Agent',
        instructions: 'Do the work.',
        model: llm,
        memory: new MockMemory({ storage }),
        ...build(host),
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({
        agents: { 'split-agent': agent },
        storage,
        pubsub,
        logger: false,
        ...(host === layout.starter && host !== layout.first ? { workers: false as const } : {}),
      });
      cleanup.push(() => mastra.shutdown());
      instances.set(host, mastra);
      return mastra;
    };
    for (const host of new Set([layout.starter, layout.first, layout.rest])) instance(host);
    await instances.get(layout.first)!.startWorkers();

    const output = await instances
      .get(layout.starter)!
      .getAgent('split-agent')
      .stream('Do the work.', { memory: { thread: 'slack-thread', resource: 'team' } });
    const chunks: any[] = [];
    const read = (async () => {
      for await (const chunk of output.fullStream) chunks.push(chunk);
    })();
    await modelStarted;
    const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
    const stopped = instances.get(layout.first)!.stopWorkers({ drainTimeout: 10_000 });
    await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
    await instances.get(layout.rest)!.startWorkers();
    release();
    await stopped;
    await read;
    return { chunks, modelCalls: (llm as any).doStreamCalls.length as number };
  }

  // COR-1694 (06 gap, W5): B's model step opens the streamed reply preview, C runs the reply tool,
  // and A reads the stream. B never sees C's tool-result nor the run's finish, so its preview stays open.
  it.fails('closes the reply preview a worker opened when the reply tool runs on another worker', async () => {
    type Message = { host: string; text: string; streamed: boolean; deleted: boolean };
    const messages: Message[] = [];
    const build: Build = host => {
      const render = {
        platform: 'slack',
        textDisplay: 'hidden',
        streaming: { enabled: true },
        chatThread: {
          async post(content: { markdown: string } | AsyncIterable<string>) {
            const message: Message = { host, text: '', streamed: false, deleted: false };
            messages.push(message);
            if (Symbol.asyncIterator in content) {
              message.streamed = true;
              for await (const chunk of content) message.text += chunk;
            } else {
              message.text = content.markdown;
            }
            return { delete: async () => void (message.deleted = true) };
          },
        },
      } as unknown as ChatChannelRenderContext;
      const resolveRender = async () => render;
      return {
        // Registered on the agent so C can rebuild it, as if COR-1688 were fixed.
        tools: ({ requestContext }) => createChannelReplyTool(requestContext, { resolveRender }),
        inputProcessors: [new ChannelReplyModeProcessor({ resolveRender, adapter: () => ({ replyMode: 'tool' }) })],
        outputProcessors: [new ChannelReplyStreamProcessor(resolveRender)],
      };
    };

    // Prerequisites are not the pinned gap: if the layout fails, hangs, or C's post fails, return so `it.fails` reports it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        run(build, [{ id: 'call-0', toolName: REPLY_TOOL_NAME, text: 'reply 0' }], {
          starter: 'A',
          first: 'B',
          rest: 'C',
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('three-instance layout did not finish in 20s')), 20_000);
        }),
      ]);
    } catch (error) {
      console.error('three-instance layout failed', error);
      return;
    } finally {
      clearTimeout(timer);
    }
    if (!messages.some(message => message.host === 'C' && !message.deleted && message.text === 'reply 0')) {
      console.error('C did not post the reply', messages);
      return;
    }

    expect(messages.filter(message => message.host !== 'C' && !message.deleted)).toEqual([]);
  }, 30_000);

  // Reported during COR-1689: in a step where some calls fail `Tool not found` on the other process,
  // the calls that do run emitted no tool-result and the run ended instead of returning to the model.
  it('returns to the model after a step where only some calls are found on the other process', async () => {
    const echo = createTool({
      id: 'echo',
      description: 'Echo',
      inputSchema: z.object({ text: z.string() }),
      execute: async ({ text }) => ({ echoed: text }),
    });
    const { chunks, modelCalls } = await run(
      () => ({
        tools: { echo },
        inputProcessors: [
          {
            id: 'adds-tool',
            processInputStep: ({ tools }) => ({
              tools: {
                ...tools,
                note: createTool({
                  id: 'note',
                  description: 'Take a note',
                  inputSchema: z.object({ text: z.string() }),
                  execute: async ({ text }) => ({ noted: text }),
                }),
              },
            }),
          } satisfies Processor,
        ],
      }),
      [
        { id: 'call-note', toolName: 'note', text: 'a' },
        { id: 'call-echo', toolName: 'echo', text: 'b' },
      ],
      { starter: 'A', first: 'A', rest: 'B' },
    );

    expect(chunks.filter(c => c.type === 'tool-result').map(c => c.payload.result)).toEqual([{ echoed: 'b' }]);
    expect(chunks.some(c => c.type === 'tool-error' && c.payload.toolCallId === 'call-note')).toBe(true);
    expect(modelCalls).toBe(2);
  }, 30_000);
});
