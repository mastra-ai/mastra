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
import type { EventCallback } from '../../../events/types';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { InputProcessor, OutputProcessor, Processor } from '../../../processors';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

const CALLS = 6;
const texts = Array.from({ length: CALLS }, (_, i) => `reply ${i}`);

/** First step: one tool call per text, its args streamed in; second step: plain text. */
function model(toolName: string, { partDelayMs = 0 } = {}) {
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
        stream: partDelayMs
          ? new ReadableStream<LanguageModelV2StreamPart>({
              async start(controller) {
                for (const part of all) {
                  controller.enqueue(part);
                  await new Promise(resolve => setTimeout(resolve, partDelayMs));
                }
                controller.close();
              },
            })
          : convertArrayToReadableStream(all),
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

function start(mastra: Mastra) {
  return mastra.getAgent('split-agent').stream('Post the replies.', { memory: { thread: THREAD, resource: 'team' } });
}

async function stream(mastra: Mastra) {
  const output = await start(mastra);
  const chunks: any[] = [];
  for await (const chunk of output.fullStream) chunks.push(chunk);
  return chunks;
}

/**
 * One process's connection to the shared bus. Closing it drops only that process's
 * subscriptions, as a process exit does, instead of closing the bus for everyone.
 */
function connection(bus: EventEmitterPubSub): EventEmitterPubSub {
  const subscriptions = new Set<[string, EventCallback]>();
  return new Proxy(bus, {
    get(target, key) {
      if (key === 'subscribe') {
        return async (topic: string, cb: EventCallback, options?: unknown) => {
          subscriptions.add([topic, cb]);
          return target.subscribe(topic, cb, options as never);
        };
      }
      if (key === 'close') {
        return async () => {
          for (const [topic, cb] of subscriptions) await target.unsubscribe(topic, cb);
          subscriptions.clear();
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

const outcomes = (chunks: any[]) =>
  Object.fromEntries(
    chunks
      .filter(chunk => chunk.type === 'tool-result' || chunk.type === 'tool-error')
      .map(chunk => [
        chunk.payload.args?.text ?? chunk.payload.toolCallId,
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
    { aRunsSteps = true, partDelayMs = 0 } = {},
  ) {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const llm = model(toolName, { partDelayMs });
    const connections: Record<string, EventEmitterPubSub> = {};
    const instance = (host: string, workers?: false) => {
      connections[host] = connection(pubsub);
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
        pubsub: connections[host],
        logger: false,
        workers,
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const a = instance('A', aRunsSteps ? undefined : false);
    await instance('B').startWorkers();
    // A crash: A's subscriptions are gone, with no graceful handover of its runs.
    const crashA = () => connections.A!.close();
    return { a, storage, crashA };
  }

  /** The `reply_in_thread` results stored on the run's thread. */
  async function storedResults(storage: InMemoryStore) {
    const memory = (await storage.getStore('memory'))!;
    const { messages } = await memory.listMessages({ threadId: THREAD });
    const results: Record<string, unknown> = {};
    for (const message of messages) {
      for (const part of message.content.parts ?? []) {
        if (part.type !== 'tool-invocation' || part.toolInvocation.state !== 'result') continue;
        results[part.toolInvocation.args.text] = part.toolInvocation.result;
      }
    }
    return results;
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

  it('runs reply_in_thread on whichever process gets its tool step and posts each reply once', async () => {
    const slack = slackThread();
    const { a, storage } = await twoProcesses(replyMode(slack), REPLY_TOOL_NAME);

    const chunks = await stream(a);

    expect(outcomes(chunks)).toEqual(Object.fromEntries(texts.map(text => [text, { posted: true }])));
    expect(await storedResults(storage)).toEqual(Object.fromEntries(texts.map(text => [text, { posted: true }])));
    expect(slack.visible().sort()).toEqual(texts);
    // The split happened: B ran some tool steps and posted those replies whole.
    expect(slack.messages.some(message => message.host === 'B' && !message.streamed)).toBe(true);
  }, 30_000);

  it('leaves no reply in the thread for a call that failed on the other process', async () => {
    const slack = slackThread();
    const { a } = await twoProcesses(replyMode(slack, 'B'), REPLY_TOOL_NAME);

    const results = outcomes(await stream(a));

    const failed = texts.filter(text => 'error' in results[text]!);
    const posted = texts.filter(text => !('error' in results[text]!));
    expect(failed.length).toBeGreaterThan(0);
    for (const text of failed) expect(results[text]).toEqual({ error: 'Slack is unreachable from this process' });
    for (const text of posted) expect(results[text]).toEqual({ posted: true });
    // Every stored result matches the thread: what failed is not there, what posted is there once.
    expect(slack.visible().sort()).toEqual(posted);
  }, 30_000);

  it('still posts every reply once when the process reading the stream goes away mid-call', async () => {
    const slack = slackThread();
    const { a, storage, crashA } = await twoProcesses(replyMode(slack), REPLY_TOOL_NAME, {
      aRunsSteps: false,
      partDelayMs: 20,
    });

    // A started the run and reads its stream; B runs every step. A crashes as soon as
    // its first preview shows text, while the model is still writing that call.
    const output = await start(a);
    void (async () => {
      for await (const _ of output.fullStream);
    })().catch(() => {});
    await waitFor(async () => slack.messages.some(message => message.host === 'A' && message.text !== ''));
    await crashA();
    await waitFor(async () => Object.keys(await storedResults(storage)).length === CALLS);

    expect(await storedResults(storage)).toEqual(Object.fromEntries(texts.map(text => [text, { posted: true }])));
    const whole = slack.messages.filter(message => !message.streamed && !message.deleted);
    expect(whole.map(message => message.host)).toEqual(texts.map(() => 'B'));
    expect(whole.map(message => message.text).sort()).toEqual(texts);
    // Known behavior: the preview A was streaming is left as it stood when A went away.
    const leftover = slack.messages.filter(message => message.streamed && !message.deleted);
    expect(leftover).toHaveLength(1);
    expect(texts[0]!.startsWith(leftover[0]!.text)).toBe(true);
  }, 30_000);

  // COR-1688 is fixed narrowly, for reply_in_thread only. Any other tool an input
  // processor adds per step is still missing on a process that didn't run the model step.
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
