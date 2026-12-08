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
import type { ChatChannelRenderContext } from '../../../channels/output-processor';
import { ChannelReplyModeProcessor } from '../../../channels/reply-mode';
import { ChannelReplyStreamProcessor, REPLY_TOOL_NAME, createChannelReplyTool } from '../../../channels/reply-tool';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { InputProcessor, OutputProcessor, Processor } from '../../../processors';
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
  return { messages, forHost };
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

type Build = (host: string) => {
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
    { handOff, answer, onChunk }: { handOff: boolean; answer?: string; onChunk?: (chunk: any) => void },
  ) {
    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    let release!: () => void;
    let entered!: () => void;
    const modelStarted = new Promise<void>(resolve => (entered = resolve));
    const gate = {
      entered,
      hold: handOff ? new Promise<void>(resolve => (release = resolve)) : undefined,
    };
    const llm = model(toolName, gate, answer);
    const instance = (host: string) => {
      const { tools, ...processors } = build(host);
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
      .stream('Post the replies.', { memory: { thread: THREAD, resource: 'team' } });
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
    }: { failPostsOn?: string; agentTool?: boolean; postsUnsentAnswer?: boolean } = {},
  ): Build {
    return host => {
      const render = {
        platform: 'slack',
        textDisplay: 'hidden',
        streaming: { enabled: true },
        chatThread: slack.forHost(host, { failPosts: host === failPostsOn }),
      } as unknown as ChatChannelRenderContext;
      const resolveRender = async () => render;
      return {
        // Registering the reply tool on the agent lets B rebuild it; reply mode then uses the agent's on A too.
        ...(agentTool
          ? { tools: ({ requestContext }) => createChannelReplyTool(requestContext, { resolveRender }) }
          : {}),
        inputProcessors: [new ChannelReplyModeProcessor({ resolveRender, adapter: () => ({ replyMode: 'tool' }) })],
        outputProcessors: [new ChannelReplyStreamProcessor(resolveRender, () => postsUnsentAnswer)],
      };
    };
  }

  const posted = Object.fromEntries(texts.map(text => [text, { posted: true }]));

  it('finishes each streamed reply in place when one process runs every step', async () => {
    const slack = slackThread();

    const results = await run(replyMode(slack), REPLY_TOOL_NAME, { handOff: false });

    expect(results).toEqual(posted);
    expect(slack.messages).toEqual(texts.map(text => ({ host: 'A', text, streamed: true, deleted: false })));
  }, 30_000);

  it('finishes each streamed reply in place when the agent registers the reply tool itself', async () => {
    const slack = slackThread();

    const results = await run(replyMode(slack, { agentTool: true }), REPLY_TOOL_NAME, { handOff: false });

    expect(results).toEqual(posted);
    expect(slack.messages).toEqual(texts.map(text => ({ host: 'A', text, streamed: true, deleted: false })));
  }, 30_000);

  // The beta case: B can't run the call (COR-1688), so A's streamed post must not stay as if it went out.
  it('deletes the streamed post of every call that fails on the other process', async () => {
    const slack = slackThread();

    const results = await run(replyMode(slack), REPLY_TOOL_NAME, { handOff: true });

    expect(Object.keys(results).sort()).toEqual(texts);
    for (const text of texts) expect(results[text]).toHaveProperty('error', expect.stringContaining('not found'));
    expect(slack.messages).toEqual(texts.map(text => ({ host: 'A', text, streamed: true, deleted: true })));
  }, 30_000);

  it('shows each reply once when the other process posts it, from the end of the step on', async () => {
    const slack = slackThread();
    let previewsAtStepEnd: boolean[] | undefined;

    const results = await run(replyMode(slack, { agentTool: true }), REPLY_TOOL_NAME, {
      handOff: true,
      // A deletes its previews while processing the step's step-finish, before passing it on.
      onChunk: chunk => {
        if (chunk.type === 'step-finish' && !previewsAtStepEnd) {
          previewsAtStepEnd = slack.messages.filter(message => message.host === 'A').map(message => message.deleted);
        }
      },
    });

    expect(results).toEqual(posted);
    // Not only at the run's end: a long job after an "On it" reply must not show it twice.
    expect(previewsAtStepEnd).toEqual(texts.map(() => true));
    const byHost = (host: string) => slack.messages.filter(message => message.host === host);
    expect(byHost('A')).toEqual(texts.map(text => ({ host: 'A', text, streamed: true, deleted: true })));
    expect(byHost('B').sort((x, y) => x.text.localeCompare(y.text))).toEqual(
      texts.map(text => ({ host: 'B', text, streamed: false, deleted: false })),
    );
  }, 30_000);

  it('leaves nothing in the thread when the other process fails to post', async () => {
    const slack = slackThread();

    const results = await run(replyMode(slack, { agentTool: true, failPostsOn: 'B' }), REPLY_TOOL_NAME, {
      handOff: true,
    });

    for (const text of texts) expect(results[text]).toHaveProperty('error');
    expect(slack.messages.filter(message => !message.deleted)).toEqual([]);
  }, 30_000);

  // The answer step runs on B and the run finishes on A; the answer is read from the run's steps.
  it("posts the run's answer when every reply call failed on the other process", async () => {
    const slack = slackThread();

    await run(replyMode(slack, { postsUnsentAnswer: true }), REPLY_TOOL_NAME, { handOff: true, answer: 'All done.' });

    expect(slack.messages.filter(message => !message.deleted).map(message => message.text)).toEqual(['All done.']);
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
