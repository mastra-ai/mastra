/**
 * COR-1688 / COR-1689: an evented run's model step and its tool steps can run
 * on different processes. In the beta deploy the old server ran the model step
 * and read the run's stream, then stopped taking steps; the new server ran the
 * tool steps. Here two Mastra instances share one storage and one pubsub. A
 * starts the run and reads its stream. To hand the tool steps to B, A stops
 * its workers while its model step is still running, which is the deploy.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentChannels } from '../../../channels/agent-channels';
import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from '../../../channels/output-processor';
import type { ChatChannelRenderContext } from '../../../channels/output-processor';
import { ChannelReplyModeProcessor } from '../../../channels/reply-mode';
import { ChannelReplyStreamProcessor, REPLY_TOOL_NAME, createChannelReplyTool } from '../../../channels/reply-tool';
import { ChannelThreadLinkButtonProcessor } from '../../../channels/thread-link-button-processor';
import { ChannelThreadLinkProcessor, markNewChannelThread } from '../../../channels/thread-link-processor';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { InputProcessor, OutputProcessor, Processor } from '../../../processors';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { AgentConfig } from '../../types';

const CALLS = 6;
const texts = Array.from({ length: CALLS }, (_, i) => `reply ${i}`);

/**
 * First step: one tool call per text, its args streamed in; second step: plain
 * text. `hold`, when set, keeps the first step open until it resolves.
 */
function model(toolName: string, gate: { entered: () => void; hold?: Promise<void> }, answer = '<empty_message>') {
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
              { type: 'text-delta', id: 't', delta: answer },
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

/** Three steps: a `note` call; text, then a `note` call; text. */
function textBeforeToolCall(): typeof model {
  const toolCall = (id: string, text: string): LanguageModelV2StreamPart => ({
    type: 'tool-call',
    toolCallId: id,
    toolName: 'note',
    input: JSON.stringify({ text }),
  });
  let call = 0;
  return (_toolName, gate) =>
    new MockLanguageModelV2({
      doStream: async () => {
        call++;
        if (call === 1) {
          gate.entered();
          await gate.hold;
        }
        const parts: LanguageModelV2StreamPart[] =
          call === 1
            ? [toolCall('call-a', 'first')]
            : call === 2
              ? [
                  { type: 'text-start', id: 't2' },
                  { type: 'text-delta', id: 't2', delta: 'Looking it up.' },
                  { type: 'text-end', id: 't2' },
                  toolCall('call-b', 'second'),
                ]
              : [
                  { type: 'text-start', id: 't3' },
                  { type: 'text-delta', id: 't3', delta: 'Done.' },
                  { type: 'text-end', id: 't3' },
                ];
        return {
          stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: `r-${call}`, modelId: 'mock', timestamp: new Date(0) },
            ...parts,
            {
              type: 'finish',
              finishReason: call < 3 ? 'tool-calls' : 'stop',
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            },
          ]),
          rawCall: { rawPrompt: null, rawSettings: {} },
        };
      },
    }) as unknown as LanguageModelV2;
}

/** A chat thread shared by both processes, as Slack is: either can edit or delete a message by id. */
function slackThread() {
  type Message = { host: string; text: string; streamed: boolean; deleted: boolean; edits: number };
  const messages: Message[] = [];
  const forHost = (host: string, { failPosts = false } = {}) => ({
    async post(content: { markdown: string } | AsyncIterable<string>) {
      if (failPosts) throw new Error('Slack is unreachable from this process');
      const message: Message = { host, text: '', streamed: false, deleted: false, edits: 0 };
      messages.push(message);
      const id = String(messages.length - 1);
      if (Symbol.asyncIterator in content) {
        message.streamed = true;
        for await (const chunk of content) message.text += chunk;
      } else {
        message.text = content.markdown;
      }
      return {
        id,
        threadId: THREAD,
        delete: async () => {
          message.deleted = true;
        },
      };
    },
  });
  const adapter = {
    async editMessage(_threadId: string, id: string, { markdown }: { markdown: string }) {
      messages[Number(id)]!.text = markdown;
      messages[Number(id)]!.edits++;
    },
    async deleteMessage(_threadId: string, id: string) {
      messages[Number(id)]!.deleted = true;
    },
  };
  return { messages, forHost, adapter };
}

const THREAD = 'slack-thread';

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

type Build = (
  host: string,
  storage: InMemoryStore,
) => {
  tools?: AgentConfig['tools'];
  inputProcessors: InputProcessor[];
  outputProcessors?: OutputProcessor[];
};

describe('evented run whose tool steps run on another process', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  /** Runs the agent on A. With `handOff`, A stops taking steps during its model step and B runs the rest. */
  async function run(
    build: Build,
    toolName: string,
    {
      handOff,
      answer,
      onChunk,
      llm: script = model,
      requestContext,
      storage = new InMemoryStore(),
      pubsub = new EventEmitterPubSub(),
    }: {
      handOff: boolean;
      answer?: string;
      onChunk?: (chunk: any) => void;
      llm?: typeof model;
      requestContext?: RequestContext;
      storage?: InMemoryStore;
      pubsub?: EventEmitterPubSub;
    },
  ) {
    let release!: () => void;
    let entered!: () => void;
    const modelStarted = new Promise<void>(resolve => (entered = resolve));
    const gate = {
      entered,
      hold: handOff ? new Promise<void>(resolve => (release = resolve)) : undefined,
    };
    const llm = script(toolName, gate, answer);
    const instance = (host: string) => {
      const { tools, ...processors } = build(host, storage);
      const agent = new Agent({
        id: 'split-agent',
        name: 'Split Agent',
        instructions: 'Post the replies.',
        model: llm,
        memory: new MockMemory({ storage }),
        ...(tools ? { tools } : {}),
        ...processors,
        durable: { executionEngine: 'evented' },
      });
      const mastra = new Mastra({ agents: { 'split-agent': agent }, storage, pubsub, logger: false });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const a = instance('A');
    await a.startWorkers();
    if (handOff) await instance('B').startWorkers();

    const output = await a
      .getAgent('split-agent')
      .stream('Post the replies.', { memory: { thread: THREAD, resource: 'team' }, requestContext });
    const chunks: any[] = [];
    const read = (async () => {
      for await (const chunk of output.fullStream) {
        chunks.push(chunk);
        onChunk?.(chunk);
      }
    })();
    if (handOff) {
      await modelStarted;
      // A stops consuming workflow events before its model step publishes the tool steps.
      const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
      const stopped = a.stopWorkers({ drainTimeout: 10_000 });
      await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
      release();
      await stopped;
    }
    await read;
    return outcomes(chunks);
  }

  /** Reply mode on Slack with streaming on and reply text hidden, as Factory runs it. */
  function replyMode(
    slack: ReturnType<typeof slackThread>,
    {
      failPostsOn,
      agentTool = false,
      postsUnsentAnswer = false,
      storage: reminderStorage,
    }: { failPostsOn?: string; agentTool?: boolean; postsUnsentAnswer?: boolean; storage?: InMemoryStore } = {},
  ): Build {
    return (host, storage) => {
      const render = {
        platform: 'slack',
        textDisplay: 'hidden',
        streaming: { enabled: true },
        adapter: slack.adapter,
        chatThread: slack.forHost(host, { failPosts: host === failPostsOn }),
      } as unknown as ChatChannelRenderContext;
      const resolveRender = async () => render;
      return {
        // Registering the reply tool on the agent lets B rebuild it; reply mode then uses the agent's on A too.
        ...(agentTool
          ? { tools: ({ requestContext }) => createChannelReplyTool(requestContext, { resolveRender }) }
          : {}),
        inputProcessors: [
          new ChannelReplyModeProcessor({
            resolveRender,
            adapter: () => ({ replyMode: 'tool' }),
            ...(reminderStorage ? { memoryStore: async () => reminderStorage.getStore('memory') } : {}),
          }),
        ],
        outputProcessors: [
          new ChannelReplyStreamProcessor(
            resolveRender,
            () => postsUnsentAnswer,
            async () => storage.getStore('memory'),
          ),
        ],
      };
    };
  }

  const posted = Object.fromEntries(texts.map(text => [text, { posted: true }]));

  it('finishes each streamed reply in place when one process runs every step', async () => {
    const slack = slackThread();

    const results = await run(replyMode(slack), REPLY_TOOL_NAME, { handOff: false });

    expect(results).toEqual(posted);
    expect(slack.messages).toEqual(texts.map(text => ({ host: 'A', text, streamed: true, deleted: false, edits: 0 })));
  }, 30_000);

  it('finishes each streamed reply in place when the agent registers the reply tool itself', async () => {
    const slack = slackThread();

    const results = await run(replyMode(slack, { agentTool: true }), REPLY_TOOL_NAME, { handOff: false });

    expect(results).toEqual(posted);
    expect(slack.messages).toEqual(texts.map(text => ({ host: 'A', text, streamed: true, deleted: false, edits: 0 })));
  }, 30_000);

  // The beta case: B can't run the call (COR-1688), so A's streamed post must not stay as if it went out.
  it('deletes the streamed post of every call that fails on the other process', async () => {
    const slack = slackThread();

    const results = await run(replyMode(slack), REPLY_TOOL_NAME, { handOff: true });

    expect(Object.keys(results).sort()).toEqual(texts);
    for (const text of texts) expect(results[text]).toHaveProperty('error', expect.stringContaining('not found'));
    expect(slack.messages).toEqual(texts.map(text => ({ host: 'A', text, streamed: true, deleted: true, edits: 0 })));
  }, 30_000);

  // COR-1738: B's tool can't reach A's live streamed post, so it used to post every reply again. A
  // now ends its post when the model has written the call and saves its message id; B adopts it.
  it('shows each reply once, streamed by one process, when the other process runs the tool', async () => {
    const slack = slackThread();

    const results = await run(replyMode(slack, { agentTool: true }), REPLY_TOOL_NAME, { handOff: true });

    expect(results).toEqual(posted);
    expect(slack.messages).toEqual(texts.map(text => ({ host: 'A', text, streamed: true, deleted: false, edits: 0 })));
  }, 30_000);

  // With no streamed post saved, the tool on B posts the reply.
  it('posts each reply whole from the other process when the streamed post fails', async () => {
    const slack = slackThread();

    const results = await run(replyMode(slack, { agentTool: true, failPostsOn: 'A' }), REPLY_TOOL_NAME, {
      handOff: true,
    });

    expect(results).toEqual(posted);
    expect(slack.messages.sort((x, y) => x.text.localeCompare(y.text))).toEqual(
      texts.map(text => ({ host: 'B', text, streamed: false, deleted: false, edits: 0 })),
    );
  }, 30_000);

  // The answer step runs on B and the run finishes on A; the answer is read from the run's steps.
  it("posts the run's answer when every reply call failed on the other process", async () => {
    const slack = slackThread();

    await run(replyMode(slack, { postsUnsentAnswer: true }), REPLY_TOOL_NAME, { handOff: true, answer: 'All done.' });

    expect(slack.messages.filter(message => !message.deleted).map(message => message.text)).toEqual(['All done.']);
  }, 30_000);

  // COR-1739: the reply reminder kept its clock in processor state, so B started a clock of its own at
  // its first model step and the run went unreminded however long it had been silent.
  it('reminds the agent to post once the run has been silent five minutes, on whichever process runs the step', async () => {
    // Date only: the evented engine's own timers have to run.
    vi.useFakeTimers({ toFake: ['Date'] });
    cleanup.push(async () => vi.useRealTimers());
    vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
    const storage = new InMemoryStore();
    const slack = slackThread();
    const prompts: string[] = [];
    let call = 0;
    const llm: typeof model = (_toolName, gate) =>
      new MockLanguageModelV2({
        doStream: async ({ prompt }) => {
          call++;
          prompts.push(JSON.stringify(prompt.filter(message => message.role !== 'system')));
          if (call === 1) {
            gate.entered();
            await gate.hold;
          }
          const parts: LanguageModelV2StreamPart[] =
            call === 1
              ? [{ type: 'tool-call', toolCallId: 'call-work', toolName: 'work', input: '{}' }]
              : [
                  { type: 'text-start', id: 't' },
                  { type: 'text-delta', id: 't', delta: '<empty_message>' },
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
    const ran: string[] = [];
    const withReplyMode = replyMode(slack, { storage });

    await run(
      (host, shared) => ({
        ...withReplyMode(host, shared),
        tools: {
          work: createTool({
            id: 'work',
            description: 'Does six minutes of work.',
            inputSchema: z.object({}),
            execute: async () => {
              ran.push(host);
              vi.setSystemTime(Date.now() + 6 * 60_000);
              return { ok: true };
            },
          }),
        },
      }),
      'work',
      { handOff: true, llm, storage },
    );

    expect(ran).toEqual(['B']);
    expect(prompts).toHaveLength(2);
    const reminders = (prompt: string) => prompt.split('since you last posted').length - 1;
    expect(reminders(prompts[0]!)).toBe(0);
    expect(reminders(prompts[1]!)).toBe(1);
    expect(prompts[1]).toContain('It has been 6 minutes since you last posted in this thread.');
  }, 30_000);

  // The thread link processor must stay idle when reply text is hidden. A's request context holds the live
  // render context, which says hidden; it does not serialize, so B's copy has none. B's model step writes
  // text, then a tool call: without the adapter's display mode the processor posted a link nobody sees and
  // set the tool call aside, which lost it from the saved message.
  it('adds no thread link to hidden reply text on the process that did not start the run', async () => {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const published: string[] = [];
    const publish = pubsub.publish.bind(pubsub);
    vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event) => {
      published.push(JSON.stringify(event));
      return publish(topic, event);
    });
    const channels = new AgentChannels({
      adapters: {
        slack: {
          adapter: { name: 'slack' } as any,
          replyMode: 'tool',
          threadLink: ({ threadId }) => `https://app.test/threads/${threadId}`,
        },
      },
      threadContext: { addSystemMessage: false },
    });
    const chatThread: Record<string, unknown> = { id: THREAD };
    chatThread.adapter = { thread: chatThread };
    const requestContext = new RequestContext();
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, { platform: 'slack', textDisplay: 'hidden', chatThread });
    requestContext.set('channel', { platform: 'slack', isDM: false });
    markNewChannelThread(requestContext);
    const ran: string[] = [];

    await run(
      host => ({
        tools: {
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
        inputProcessors: [],
        outputProcessors: channels.getOutputProcessors().filter(p => p.id === 'channel-thread-link'),
      }),
      'note',
      { handOff: true, llm: textBeforeToolCall(), requestContext, storage, pubsub },
    );

    // A stopped taking steps during its first model step, so B ran everything after it.
    expect(ran).toEqual(['B:first', 'B:second']);
    expect(published.filter(event => event.includes('mastra-channel-thread-link'))).toEqual([]);
    const { messages } = await (await storage.getStore('memory'))!.listMessages({ threadId: THREAD, perPage: false });
    const calls = messages
      .flatMap(message => (message.role === 'assistant' ? message.content.parts : []))
      .flatMap(part => (part.type === 'tool-invocation' ? [part.toolInvocation] : []));
    expect(calls).toContainEqual(
      expect.objectContaining({ toolCallId: 'call-b', toolName: 'note', args: { text: 'second' } }),
    );
  }, 30_000);

  it('leaves the link off the reply when the other process already posted it as a button', async () => {
    const storage = new InMemoryStore();
    const now = new Date();
    await (await storage.getStore('memory'))!.saveThread({
      thread: { id: THREAD, resourceId: 'team', createdAt: now, updatedAt: now },
    });
    const post = vi.fn(async (_message: unknown) => {});
    const threadLink = { placement: 'start' as const, link: () => 'https://app.test/threads/1' };
    const requestContext = new RequestContext();
    markNewChannelThread(requestContext);
    const text: string[] = [];

    await run(
      host => ({
        tools: {
          note: createTool({
            id: 'note',
            description: 'Take a note',
            inputSchema: z.object({ text: z.string() }),
            execute: async () => host,
          }),
        },
        inputProcessors: [
          new ChannelThreadLinkButtonProcessor({
            resolveRender: async () =>
              ({
                platform: 'slack',
                chatThread: { post, startTyping: async () => {} },
              }) as unknown as ChatChannelRenderContext,
            adapter: () => ({ threadLink }),
            memoryStore: async () => storage.getStore('memory'),
          }),
        ],
        outputProcessors: [new ChannelThreadLinkProcessor(threadLink)],
      }),
      'note',
      {
        handOff: true,
        llm: textBeforeToolCall(),
        requestContext,
        storage,
        onChunk: chunk => {
          if (chunk.type === 'text-delta') text.push(chunk.payload.text);
          if (chunk.type === 'tool-result') expect(chunk.payload.result).toBe('B');
        },
      },
    );

    expect(post).toHaveBeenCalledOnce();
    expect(text).toEqual(['Looking it up.', 'Done.']);
  }, 30_000);

  // COR-1688: a tool an input processor added for the model step is missing on a process that didn't run that step.
  it.fails('runs a tool an input processor added for the model step on the process that gets the tool step', async () => {
    const ran: string[] = [];
    const results = await run(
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
      { handOff: true },
    );

    expect(results).toEqual(Object.fromEntries(texts.map(text => [text, { noted: text }])));
    expect(ran.every(entry => entry.startsWith('B:'))).toBe(true);
  }, 30_000);
});
