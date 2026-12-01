/**
 * Cause 13 (COR-1688 / COR-1689): an evented run's model step and its tool
 * steps can run on different processes (deploy overlap, overlapping replicas,
 * a separate worker tier). Two Mastra instances share one storage and one
 * pubsub here. The pubsub hands each `workflows` event to the next member of
 * the consumer group, so a run's tool steps alternate between the instances
 * the way they did between the old and new server in the beta deploy.
 * Instance A starts the run and consumes its stream; B is a second worker.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ChatChannelRenderContext } from '../../../channels/output-processor';
import { ChannelReplyModeProcessor } from '../../../channels/reply-mode';
import { ChannelReplyStreamProcessor, REPLY_TOOL_NAME } from '../../../channels/reply-tool';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { InputProcessor, OutputProcessor, Processor } from '../../../processors';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

const CALLS = 6;
const texts = Array.from({ length: CALLS }, (_, i) => `reply ${i}`);

/** First step: one tool call per text, its args streamed in; second step: plain text. */
function model(toolName: string) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      call++;
      const parts: LanguageModelV2StreamPart[] =
        call === 1
          ? texts.flatMap((text, i): LanguageModelV2StreamPart[] => {
              const id = `call-${i}`;
              const input = JSON.stringify({ text });
              return [
                { type: 'tool-input-start', id, toolName },
                { type: 'tool-input-delta', id, delta: input.slice(0, 12) },
                { type: 'tool-input-delta', id, delta: input.slice(12) },
                { type: 'tool-input-end', id },
                { type: 'tool-call', toolCallId: id, toolName, input },
              ];
            })
          : [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: '<empty_message>' },
              { type: 'text-end', id: 't' },
            ];
      const all: LanguageModelV2StreamPart[] = [
        { type: 'stream-start', warnings: [] },
        { type: 'response-metadata', id: `r-${call}`, modelId: 'mock', timestamp: new Date(0) },
        ...parts,
        {
          type: 'finish',
          finishReason: call === 1 ? 'tool-calls' : 'stop',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ];
      return {
        stream: convertArrayToReadableStream(all),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  }) as unknown as LanguageModelV2;
}

/** A chat thread shared by both processes, as Slack is. */
function slackThread() {
  type Message = { host: string; text: string; streamed: boolean; deleted: boolean };
  const messages: Message[] = [];
  const forHost = (host: string, { failPosts = false } = {}) => ({
    async post(content: { markdown: string } | AsyncIterable<string>) {
      if (failPosts) throw new Error('Slack is unreachable from this process');
      const message: Message = { host, text: '', streamed: false, deleted: false };
      messages.push(message);
      if (Symbol.asyncIterator in content) {
        message.streamed = true;
        for await (const chunk of content) message.text += chunk;
      } else {
        message.text = content.markdown;
      }
      return {
        delete: async () => {
          message.deleted = true;
        },
      };
    },
  });
  const visible = () => messages.filter(message => !message.deleted).map(message => message.text);
  return { messages, forHost, visible };
}

const THREAD = 'slack-thread';

async function stream(mastra: Mastra) {
  const output = await mastra
    .getAgent('split-agent')
    .stream('Post the replies.', { memory: { thread: THREAD, resource: 'team' } });
  const chunks: any[] = [];
  for await (const chunk of output.fullStream) chunks.push(chunk);
  return chunks;
}

const outcomes = (chunks: any[]) =>
  Object.fromEntries(
    chunks
      .filter(chunk => chunk.type === 'tool-result' || chunk.type === 'tool-error')
      .map(chunk => [
        // Keyed by call: a tool-not-found error carries no args.
        texts[Number(chunk.payload.toolCallId.replace('call-', ''))],
        chunk.type === 'tool-result' ? chunk.payload.result : { error: chunk.payload.error?.message },
      ]),
  );

describe('evented run whose steps alternate between two processes', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  async function twoProcesses(
    build: (host: string) => { inputProcessors: InputProcessor[]; outputProcessors?: OutputProcessor[] },
    toolName: string,
  ) {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const llm = model(toolName);
    const instance = (host: string) => {
      const agent = new Agent({
        id: 'split-agent',
        name: 'Split Agent',
        instructions: 'Post the replies.',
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
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const a = instance('A');
    await instance('B').startWorkers();
    return { a };
  }

  /** Reply mode on Slack with streaming on and reply text hidden, as Factory runs it. */
  function replyMode(slack: ReturnType<typeof slackThread>, failPostsOn?: string) {
    return (host: string) => {
      const render = {
        platform: 'slack',
        textDisplay: 'hidden',
        streaming: { enabled: true },
        chatThread: slack.forHost(host, { failPosts: host === failPostsOn }),
      } as unknown as ChatChannelRenderContext;
      return {
        inputProcessors: [
          new ChannelReplyModeProcessor({ resolveRender: async () => render, adapter: () => ({ replyMode: 'tool' }) }),
        ],
        outputProcessors: [new ChannelReplyStreamProcessor(async () => render)],
      };
    };
  }

  // The beta case: a tool step that fails on the process that doesn't hold the streamed
  // post (today: "Tool not found", COR-1688; here also a post that fails) must not leave
  // that post in the thread as if the reply went out.
  it('leaves no reply in the thread for a call that failed on the other process', async () => {
    const slack = slackThread();
    const { a } = await twoProcesses(replyMode(slack, 'B'), REPLY_TOOL_NAME);

    const results = outcomes(await stream(a));

    const failed = texts.filter(text => results[text] && 'error' in results[text]);
    expect(failed.length).toBeGreaterThan(0);
    for (const text of texts)
      if (results[text] && !failed.includes(text)) expect(results[text]).toEqual({ posted: true });
    // What failed is not in the thread; every other reply is there once.
    expect(slack.visible().sort()).toEqual(texts.filter(text => !failed.includes(text)));
  }, 30_000);

  // COR-1688: a tool an input processor added for the model step (reply_in_thread
  // included) is missing on a process that didn't run that step.
  it.fails('runs any tool an input processor added for the model step on whichever process gets the tool step', async () => {
    const ran: string[] = [];
    const { a } = await twoProcesses(
      host => ({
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
                  execute: async ({ text }) => {
                    ran.push(`${host}:${text}`);
                    return { noted: text };
                  },
                }),
              },
            }),
          } satisfies Processor,
        ],
      }),
      'note',
    );

    const results = outcomes(await stream(a));

    expect(results).toEqual(Object.fromEntries(texts.map(text => [text, { noted: text }])));
    expect(ran.some(entry => entry.startsWith('B:'))).toBe(true);
  }, 30_000);
});
