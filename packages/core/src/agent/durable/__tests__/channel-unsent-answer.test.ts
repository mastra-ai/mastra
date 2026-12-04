/**
 * A channel run that ends its turn with plain text and no `reply_in_thread` post gets that text
 * posted for it. When that goes wrong, the run finishes cleanly and the person in Slack never sees
 * the answer.
 *
 * Every case runs on each engine and on Managed Agents' shape on the evented engine: the process
 * that starts the run and reads its stream runs no steps; every step runs on a worker. The answer
 * has to reach the thread however the steps are spread, as it does on the default engine.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AgentChannels } from '../../../channels/agent-channels';
import type { ChatChannelRenderContext } from '../../../channels/output-processor';
import { ChannelReplyModeProcessor } from '../../../channels/reply-mode';
import { ChannelReplyStreamProcessor, REPLY_TOOL_NAME } from '../../../channels/reply-tool';
import { resolveChannelRenderContext } from '../../../channels/thread-lookup';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { ProcessInputStepArgs } from '../../../processors';
import type { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

const ANSWER = 'All three tasks are done. Here is the write-up.';
const NOTE = 'Working on it.';
const CLOSING = 'Done — I posted the write-up in the thread.';

/** A long answer, and a closing remark that repeats most of it, as models write after posting one. */
const LONG_ANSWER =
  'All three tasks are done. Pack a blanket, sandwiches and lemonade the night before, and pick a shady spot near the lake.';
const RESTATED =
  'Done! All three tasks are complete: pack a blanket, sandwiches and lemonade the night before, then pick a shady spot near the lake and enjoy.';

/** The chat thread the run came in on. */
const OWN_THREAD = 'slack:C1:1';

/**
 * One model step: a plain tool call (like `task_write`), a `reply_in_thread` call (`rejected` adds
 * a key the tool's schema refuses, as models do; `alongside` adds a plain tool call to the same
 * step, like `task_complete`), a `postMessage` call into a chat thread (the run's own by default),
 * or the final text.
 */
type Step =
  | { note: true }
  | { reply: string; rejected?: true; alongside?: true }
  | { post: string; to?: string }
  | { text: string };

function model(steps: Step[]) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      const step = steps[call++]!;
      const note = (id: string): LanguageModelV2StreamPart => ({
        type: 'tool-call',
        toolCallId: id,
        toolName: 'note',
        input: JSON.stringify({ text: 'plan' }),
      });
      const parts: LanguageModelV2StreamPart[] =
        'note' in step
          ? [note(`c${call}`)]
          : 'reply' in step
            ? [
                {
                  type: 'tool-call',
                  toolCallId: `c${call}`,
                  toolName: REPLY_TOOL_NAME,
                  input: JSON.stringify(step.rejected ? { text: step.reply, threadId: 't' } : { text: step.reply }),
                },
                ...(step.alongside ? [note(`c${call}b`)] : []),
              ]
            : 'post' in step
              ? [
                  {
                    type: 'tool-call',
                    toolCallId: `c${call}`,
                    toolName: 'postMessage',
                    input: JSON.stringify({ threadId: step.to ?? OWN_THREAD, message: step.post }),
                  },
                ]
              : [
                  { type: 'text-start', id: 't' },
                  { type: 'text-delta', id: 't', delta: step.text },
                  { type: 'text-end', id: 't' },
                ];
      return {
        stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `r-${call}`, modelId: 'mock', timestamp: new Date(0) },
          ...parts,
          {
            type: 'finish',
            finishReason: 'text' in step ? 'stop' : 'tool-calls',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  }) as unknown as LanguageModelV2;
}

/** Events cross a real transport as JSON, as they do through Redis. */
class SerializingPubSub extends EventEmitterPubSub {
  async publish(topic: string, event: any) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

type Engine = 'plain' | 'default' | 'evented';

describe('a channel run that answers in plain text', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
  });

  async function run(
    engine: Engine,
    workers: readonly string[],
    readerRunsSteps: boolean,
    steps: Step[],
    { failPosts = [], memoryMovesMessages = false }: { failPosts?: string[]; memoryMovesMessages?: boolean } = {},
  ) {
    const storage = new InMemoryStore();
    const pubsub = new SerializingPubSub();
    const posted: string[] = [];
    const llm = model(steps);
    const instance = (runsSteps: boolean) => {
      const render = {
        platform: 'slack',
        textDisplay: 'hidden',
        streaming: { enabled: false },
        chatThread: {
          id: OWN_THREAD,
          async post({ markdown }: { markdown: string }) {
            if (failPosts.includes(markdown)) throw new Error('Slack is unreachable');
            posted.push(markdown);
            return { id: `m${posted.length}`, delete: async () => {} };
          },
        },
      } as unknown as ChatChannelRenderContext;
      // Like a channel-backed agent: find the chat thread from the run's memory thread.
      const channels = {
        buildRenderContextForThread: async (threadId: string) => (threadId === 'slack-thread' ? render : undefined),
      } as unknown as AgentChannels;
      const resolveRender = async (requestContext?: RequestContext) =>
        resolveChannelRenderContext(requestContext, () => channels);
      const agent = new Agent({
        id: 'answer-agent',
        name: 'Answer Agent',
        instructions: 'Answer in the thread.',
        model: llm,
        memory: new MockMemory({ storage }),
        tools: {
          note: createTool({
            id: 'note',
            description: 'Take a note',
            inputSchema: z.object({ text: z.string() }),
            execute: async ({ text }) => ({ noted: text }),
          }),
          // Stands in for the channel's `postMessage` tool: same input and result.
          postMessage: createTool({
            id: 'postMessage',
            description: 'Post a message to a chat thread',
            inputSchema: z.object({ threadId: z.string(), message: z.string() }),
            execute: async ({ threadId, message }) => {
              if (threadId === OWN_THREAD) posted.push(message);
              return { messageId: `p${posted.length}`, threadId };
            },
          }),
        },
        inputProcessors: [
          new ChannelReplyModeProcessor({ resolveRender, adapter: () => ({ replyMode: 'tool' }) }),
          // Like Observational Memory: from the second step on, it saves the run's earlier messages
          // and takes them out of the run's response.
          ...(memoryMovesMessages
            ? [
                {
                  id: 'moves-messages',
                  processInputStep: ({ messageList, stepNumber }: ProcessInputStepArgs) => {
                    if (stepNumber > 0) messageList.clear.response.db();
                    return messageList;
                  },
                },
              ]
            : []),
        ],
        outputProcessors: [new ChannelReplyStreamProcessor(resolveRender, () => true)],
        ...(engine === 'plain' ? {} : { durable: { executionEngine: engine } }),
      });
      const mastra = new Mastra({
        agents: { 'answer-agent': agent },
        storage,
        pubsub,
        logger: false,
        ...(runsSteps ? {} : { workers: false as const }),
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const reader = instance(readerRunsSteps);
    if (readerRunsSteps) await reader.startWorkers();
    for (const _host of workers) await instance(true).startWorkers();

    const output = await reader.getAgent('answer-agent').stream('Make a task list, then write it up.', {
      memory: { thread: 'slack-thread', resource: 'team' },
    });
    for await (const _chunk of output.fullStream) {
      // drain
    }
    // The fallback post may land just after the stream ends.
    await new Promise(resolve => setTimeout(resolve, 50));
    return posted;
  }

  const topologies = [
    ['a plain agent', 'plain', [], true],
    ['the default engine', 'default', [], true],
    ['one evented process that starts the run and runs its steps', 'evented', [], true],
    ['an evented reader and one worker', 'evented', ['w1'], false],
    ['an evented reader and two workers', 'evented', ['w1', 'w2'], false],
  ] as const;

  // With two workers a `reply_in_thread` call can run on a worker that didn't run the model step, where
  // the tool the reply-mode processor added is "not found" (COR-1688, pinned in
  // evented-processor-tool-split.test.ts). Cases that call it leave that layout out.
  const replyTopologies = topologies.filter(([, , workers]) => workers.length < 2);

  // Technical: the processor that collects the answer's text runs where the answer step ran, but only
  // the process reading the stream sees the run finish, so on a worker nothing is posted (COR-1694).
  it.each(topologies)('posts an answer that follows a tool call once, on %s', async (_name, engine, workers, reads) => {
    expect(await run(engine, workers, reads, [{ note: true }, { text: ANSWER }])).toEqual([ANSWER]);
  });

  it.each(topologies)('posts a single-step answer once, on %s', async (_name, engine, workers, reads) => {
    expect(await run(engine, workers, reads, [{ text: ANSWER }])).toEqual([ANSWER]);
  });

  it.each(replyTopologies)(
    'posts no closing remark after the run replied with its answer, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: ANSWER }, { text: CLOSING }])).toEqual([ANSWER]);
    },
  );

  // Technical: any earlier reply marks the run as replied, so an "On it" note posted before more work
  // suppresses the answer written at the end, on every engine.
  it.each(replyTopologies)(
    'posts the answer written after a progress note and more work, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: NOTE }, { note: true }, { text: ANSWER }])).toEqual([
        NOTE,
        ANSWER,
      ]);
    },
  );

  // Technical: a progress note can be the run's last action before it writes the answer
  // ("Posting the write-up now." then plain text), so text after a reply is not taken as a sign-off.
  it.each(replyTopologies)(
    'posts the answer written right after a progress note, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: NOTE }, { text: ANSWER }])).toEqual([NOTE, ANSWER]);
    },
  );

  // Technical: a run that replies alongside other work (like `task_complete`) and then writes text may
  // be adding its answer after a progress note, or signing off after posting the answer. The ending is
  // posted unless it is shorter than the reply or repeats most of its words.
  it.each(replyTopologies)(
    'posts the answer written after a progress note posted alongside other work, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: NOTE, alongside: true }, { text: ANSWER }])).toEqual([
        NOTE,
        ANSWER,
      ]);
    },
  );

  it.each(replyTopologies)(
    'posts no sign-off after an answer posted alongside other work, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: ANSWER, alongside: true }, { text: CLOSING }])).toEqual([
        ANSWER,
      ]);
    },
  );

  it.each(replyTopologies)(
    'posts no closing remark that repeats an answer posted alongside other work, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: LONG_ANSWER, alongside: true }, { text: RESTATED }])).toEqual([
        LONG_ANSWER,
      ]);
    },
  );

  // Technical: a call the tool refused still ends in a tool result, which marks the run as replied
  // although nothing reached the thread, on every engine.
  it.each(replyTopologies)(
    'posts the answer when the tool refused the run’s reply, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: NOTE, rejected: true }, { text: ANSWER }])).toEqual([ANSWER]);
    },
  );

  // Technical: when `reply_in_thread` fails, models fall back to the channel's `postMessage` tool and
  // then end with the same answer. Only a post into the run's own thread puts the answer there.
  it.each(topologies)(
    'posts no repeat of an answer the run posted into its thread with postMessage, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ post: ANSWER }, { text: ANSWER }])).toEqual([ANSWER]);
    },
  );

  it.each(topologies)(
    'posts the answer the run posted only into another thread, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ post: ANSWER, to: 'slack:C1:2' }, { text: ANSWER }])).toEqual([
        ANSWER,
      ]);
    },
  );

  it.each(replyTopologies)(
    'decides the same when memory moves the run’s earlier messages out, on %s',
    async (_name, engine, workers, reads) => {
      expect(
        await run(engine, workers, reads, [{ reply: ANSWER }, { text: CLOSING }], { memoryMovesMessages: true }),
      ).toEqual([ANSWER]);
    },
  );

  it.each(replyTopologies)(
    'posts the answer when the run’s reply failed to post, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: NOTE }, { text: ANSWER }], { failPosts: [NOTE] })).toEqual([
        ANSWER,
      ]);
    },
  );
});
