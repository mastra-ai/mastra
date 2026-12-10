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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { FGADeniedError } from '../../../auth/ee/fga-check';
import type { IFGAProvider } from '../../../auth/ee/interfaces/fga';
import { InMemoryServerCache } from '../../../cache';
import type { AgentChannels } from '../../../channels/agent-channels';
import type { ChatChannelRenderContext } from '../../../channels/output-processor';
import { ChannelReplyModeProcessor } from '../../../channels/reply-mode';
import { ChannelReplyStreamProcessor, createChannelReplyTool, REPLY_TOOL_NAME } from '../../../channels/reply-tool';
import { resolveChannelRenderContext } from '../../../channels/thread-lookup';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { ProcessInputStepArgs, ProcessToolResultArgs } from '../../../processors';
import { RequestContext } from '../../../request-context';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

const ANSWER = 'All three tasks are done. Here is the write-up.';
const NOTE = 'Working on it.';
const CLOSING = 'Done — I posted the write-up in the thread.';

/** A short answer, and a sign-off longer than it that shares none of its words. */
const SHORT_ANSWER = 'Yes, it is live.';
const SIGN_OFF = 'Let me know if you need anything else!';

/** Greetings a model kept posting, one per step, after being asked to say hi. */
const GREETING = 'Hi team, how are you?';
const SECOND_GREETING = 'Hello team, hope you are well.';

/** The chat thread the run came in on. */
const OWN_THREAD = 'slack:C1:1';

/**
 * One model step: a plain tool call (like `task_write`), a `reply_in_thread` call (`final` marks it
 * as the answer; `then` is text written after the call in the same response; `rejected` adds a key
 * the tool's schema refuses, as models do), a `postMessage` call
 * into a chat thread (the run's own by default), the final text, or text the model is still writing
 * when the run is cancelled.
 */
type Step =
  | { note: true }
  | { reply: string; final?: true; rejected?: true; then?: string }
  | { post: string; to?: string }
  | { text: string }
  | { partial: string };

/** Streams the text, then holds the response open until the run is cancelled. */
function unfinished(text: string, abortSignal?: AbortSignal) {
  return new ReadableStream<LanguageModelV2StreamPart>({
    start(controller) {
      controller.enqueue({ type: 'stream-start', warnings: [] });
      controller.enqueue({ type: 'text-start', id: 't' });
      controller.enqueue({ type: 'text-delta', id: 't', delta: text });
      abortSignal?.addEventListener(
        'abort',
        () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          controller.error(err);
        },
        { once: true },
      );
    },
  });
}

function text(delta: string): LanguageModelV2StreamPart[] {
  return [
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta },
    { type: 'text-end', id: 't' },
  ];
}

/** With `streamsReplies`, a `reply_in_thread` call's arguments arrive in pieces before the call, as providers stream them. */
function model(steps: Step[], streamsReplies = false) {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async ({ abortSignal }) => {
      const step = steps[call++]!;
      if ('partial' in step) {
        return { stream: unfinished(step.partial, abortSignal), rawCall: { rawPrompt: null, rawSettings: {} } };
      }
      const note = (id: string): LanguageModelV2StreamPart => ({
        type: 'tool-call',
        toolCallId: id,
        toolName: 'note',
        input: JSON.stringify({ text: 'plan' }),
      });
      const replyInput =
        'reply' in step
          ? JSON.stringify({
              text: step.reply,
              ...(step.final && { final: true }),
              ...(step.rejected && { threadId: 't' }),
            })
          : '';
      const parts: LanguageModelV2StreamPart[] =
        'note' in step
          ? [note(`c${call}`)]
          : 'reply' in step
            ? [
                ...(streamsReplies
                  ? ([
                      { type: 'tool-input-start', id: `c${call}`, toolName: REPLY_TOOL_NAME },
                      { type: 'tool-input-delta', id: `c${call}`, delta: replyInput.slice(0, 15) },
                      { type: 'tool-input-delta', id: `c${call}`, delta: replyInput.slice(15) },
                      { type: 'tool-input-end', id: `c${call}` },
                    ] satisfies LanguageModelV2StreamPart[])
                  : []),
                { type: 'tool-call', toolCallId: `c${call}`, toolName: REPLY_TOOL_NAME, input: replyInput },
                ...(step.then ? text(step.then) : []),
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
              : text(step.text);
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

/** A message in the chat thread: posted whole, or streamed in as the model wrote it. */
type ThreadMessage = { text: string; streamed: boolean; deleted: boolean };

/** What each `reply_in_thread` call of a run returned, in order. */
type RunReport = { replies: unknown[]; heldForApproval?: string[]; errors?: string[]; denied?: string[] };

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
    {
      failPosts = [],
      memoryMovesMessages = false,
      outsideThread = false,
      blocksReplies = false,
      nextRun = [],
      streamsInto,
      slackHoldsStreams = false,
      report,
      requireToolApproval = false,
      fga,
      streaming = true,
      toolStreaming = streaming,
      declinesHeldCall = false,
    }: {
      failPosts?: string[];
      memoryMovesMessages?: boolean;
      outsideThread?: boolean;
      /** A processor blocks every `reply_in_thread` result after the tool posted it. */
      blocksReplies?: boolean;
      /** Steps of a second run that reuses the first run's request context. */
      nextRun?: Step[];
      /**
       * Streams replies into the thread, as Slack does, with the reply tool registered on the
       * agent as Factory does. Every message the thread gets lands here.
       */
      streamsInto?: ThreadMessage[];
      /** Slack never completes a streamed post, and the person cancels the run once one opens. */
      slackHoldsStreams?: boolean;
      /** Filled with what each `reply_in_thread` call returned. */
      report?: RunReport;
      /** The run asks approval for every tool call, as a host does when its user hasn't allowed tools. */
      requireToolApproval?: boolean;
      /** Tool authorization on every process's server, with the run started by a signed-in user. */
      fga?: IFGAProvider;
      /** With `streamsInto`: whether the adapter streams. */
      streaming?: boolean;
      /** The `streaming` option the registered reply tool is built with, the adapter's unless set. */
      toolStreaming?: boolean;
      /** The person declines the call the run is held on. */
      declinesHeldCall?: boolean;
    } = {},
  ) {
    const storage = new InMemoryStore();
    const pubsub = new SerializingPubSub();
    // Shared like Redis in production: the processes read one run log.
    const cache = new InMemoryServerCache();
    const posted: string[] = [];
    const llm = model([...steps, ...nextRun], !!streamsInto);
    /** The `reply_in_thread` calls recorded on the run's memory thread. */
    const recorded = async () => {
      const thread = await (await storage.getStore('memory'))!.getThreadById({ threadId: 'slack-thread' });
      return (thread?.metadata?.mastra__channelReplies as string[] | undefined) ?? [];
    };
    let streamOpened!: () => void;
    const slackHolding = new Promise<void>(resolve => (streamOpened = resolve));
    const instance = (runsSteps: boolean) => {
      const render = {
        platform: 'slack',
        textDisplay: 'hidden',
        streaming: { enabled: !!streamsInto && streaming },
        chatThread: {
          id: OWN_THREAD,
          async post(content: { markdown: string } | AsyncIterable<string>) {
            if (Symbol.asyncIterator in content) {
              if (slackHoldsStreams) {
                streamOpened();
                return new Promise(() => {});
              }
              const message: ThreadMessage = { text: '', streamed: true, deleted: false };
              streamsInto?.push(message);
              for await (const chunk of content) message.text += chunk;
              return { id: `s${streamsInto?.length}`, delete: async () => void (message.deleted = true) };
            }
            const { markdown } = content;
            if (failPosts.includes(markdown)) throw new Error('Slack is unreachable');
            posted.push(markdown);
            streamsInto?.push({ text: markdown, streamed: false, deleted: false });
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
      const tools = {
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
      };
      const agent = new Agent({
        id: 'answer-agent',
        name: 'Answer Agent',
        instructions: 'Answer in the thread.',
        model: llm,
        memory: new MockMemory({ storage }),
        tools: streamsInto
          ? ({ requestContext }) => ({
              ...tools,
              ...createChannelReplyTool(requestContext, { resolveRender, streaming: toolStreaming }),
            })
          : tools,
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
        outputProcessors: [
          new ChannelReplyStreamProcessor(
            resolveRender,
            () => true,
            streamsInto ? async () => storage.getStore('memory') : undefined,
          ),
          ...(blocksReplies
            ? [
                {
                  id: 'blocks-replies',
                  processToolResult: ({ toolName, abort }: ProcessToolResultArgs) => {
                    if (toolName === REPLY_TOOL_NAME) abort('Reply blocked.');
                  },
                },
              ]
            : []),
        ],
        ...(engine === 'plain' ? {} : { durable: { executionEngine: engine } }),
      });
      const mastra = new Mastra({
        agents: { 'answer-agent': agent },
        storage,
        pubsub,
        cache,
        logger: false,
        ...(fga ? { server: { fga } } : {}),
        ...(runsSteps ? {} : { workers: false as const }),
      });
      cleanup.push(() => mastra.shutdown());
      return mastra;
    };
    const reader = instance(readerRunsSteps);
    if (readerRunsSteps) await reader.startWorkers();
    for (const _host of workers) await instance(true).startWorkers();

    // The person cancels the run once its unfinished answer starts to arrive.
    const cancels = steps.some(step => 'partial' in step);
    const agent = reader.getAgent('answer-agent');
    // Core's channel handler marks a run the thread started; a web prompt on a linked thread has no mark.
    const requestContext = new RequestContext();
    if (!outsideThread) {
      requestContext.set('channel', { platform: 'slack', eventType: 'message', threadId: OWN_THREAD, userId: 'U1' });
    }
    if (fga) requestContext.set('user', { id: 'U1' });
    for (const prompt of nextRun.length
      ? ['Make a task list, then write it up.', 'And now?']
      : ['Make a task list, then write it up.']) {
      const output = await agent.stream(prompt, {
        memory: { thread: 'slack-thread', resource: 'team' },
        requestContext,
        ...(requireToolApproval ? { requireToolApproval } : {}),
      });
      if (slackHoldsStreams) {
        // Cancelled once the call is recorded, so the model step is waiting on Slack to finish the post.
        void slackHolding
          .then(() => vi.waitFor(async () => expect(await recorded()).not.toEqual([]), { timeout: 5_000 }))
          .then(() => agent.abortRunStream(output.runId!));
      }
      let held: string | undefined;
      const read = async (stream: typeof output.fullStream) => {
        for await (const chunk of stream) {
          if (cancels && chunk.type === 'text-delta') agent.abortRunStream(output.runId!);
          if (chunk.type === 'error') report?.errors?.push(String((chunk.payload.error as Error)?.message));
          if (
            (chunk.type === 'tool-result' || chunk.type === 'tool-error') &&
            chunk.payload.toolName === REPLY_TOOL_NAME
          ) {
            report?.replies.push(chunk.type === 'tool-result' ? chunk.payload.result : { error: chunk.payload.error });
          }
          if (chunk.type === 'tool-output-denied') report?.denied?.push(chunk.payload.toolName);
          // The durable engines keep a run held for approval open, so stop reading there.
          if (chunk.type === 'tool-call-approval') {
            report?.heldForApproval?.push(chunk.payload.toolName);
            held = chunk.payload.toolCallId;
            break;
          }
        }
      };
      await read(output.fullStream);
      if (declinesHeldCall && held) {
        const toolCallId = held;
        held = undefined;
        // Retried until the run's suspension is saved, which the durable engines do after the chunk.
        const resumed = await vi.waitFor(
          () =>
            agent.declineToolCall({
              runId: output.runId!,
              toolCallId,
              memory: { thread: 'slack-thread', resource: 'team' },
              requestContext,
            }),
          { timeout: 5_000 },
        );
        await read(resumed.fullStream);
      }
      // The fallback post may land just after the stream ends.
      await new Promise(resolve => setTimeout(resolve, 50));
    }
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

  // Technical: the durable engines end a cancelled run with `abort`, the plain agent with `aborted`.
  it.each(topologies)(
    'posts nothing for a run cancelled while it writes its answer, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ note: true }, { partial: 'All three tasks are' }])).toEqual([]);
    },
  );

  it.each(replyTopologies)(
    'posts no closing remark after the run replied with its answer, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: ANSWER, final: true }, { text: CLOSING }])).toEqual([ANSWER]);
    },
  );

  it.each(replyTopologies)(
    'posts no sign-off longer than the short answer the run replied with, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: SHORT_ANSWER, final: true }, { text: SIGN_OFF }])).toEqual([
        SHORT_ANSWER,
      ]);
    },
  );

  it.each(replyTopologies)(
    'posts no remark the model wrote after its final reply in the same response, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: ANSWER, final: true, then: CLOSING }])).toEqual([ANSWER]);
    },
  );

  it.each(replyTopologies)(
    'posts one greeting when the model keeps greeting after its final reply, on %s',
    async (_name, engine, workers, reads) => {
      expect(
        await run(engine, workers, reads, [
          { reply: GREETING, final: true },
          { reply: SECOND_GREETING, final: true },
          { text: '' },
        ]),
      ).toEqual([GREETING]);
    },
  );

  // A web prompt on a linked thread answers in the web chat, so a reply into the thread doesn't end it.
  it.each(replyTopologies)(
    'keeps a run from outside the thread going after its final reply, on %s',
    async (_name, engine, workers, reads) => {
      expect(
        await run(
          engine,
          workers,
          reads,
          [{ reply: GREETING, final: true }, { reply: SECOND_GREETING, final: true }, { text: '' }],
          { outsideThread: true },
        ),
      ).toEqual([GREETING, SECOND_GREETING]);
    },
  );

  // A caller may pass one request context to several runs.
  it.each(replyTopologies)(
    'lets the next run on the same request context finish after a processor blocked a final reply, on %s',
    async (_name, engine, workers, reads) => {
      expect(
        await run(engine, workers, reads, [{ reply: ANSWER, final: true }], {
          blocksReplies: true,
          nextRun: [{ note: true }, { text: SHORT_ANSWER }],
        }),
      ).toEqual([ANSWER, SHORT_ANSWER]);
    },
  );

  it.each(replyTopologies)(
    'keeps the run going when the tool refused its final reply, on %s',
    async (_name, engine, workers, reads) => {
      expect(
        await run(engine, workers, reads, [{ reply: ANSWER, final: true, rejected: true }, { text: ANSWER }]),
      ).toEqual([ANSWER]);
    },
  );

  // A note like "Posting a short explanation…" is not the answer, so the text the run ends with is.
  it.each(replyTopologies)(
    'posts the answer the run announced in a reply and then wrote as text, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: NOTE }, { text: ANSWER }])).toEqual([NOTE, ANSWER]);
    },
  );

  it.each(replyTopologies)(
    'posts the answer written after a progress note and more work, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: NOTE }, { note: true }, { text: ANSWER }])).toEqual([
        NOTE,
        ANSWER,
      ]);
    },
  );

  it.each(replyTopologies)(
    'posts no repeat of an answer the run replied with, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ reply: ANSWER }, { text: ANSWER }])).toEqual([ANSWER]);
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
  // then end with the same answer. Only a post of that same text into the run's own thread puts the
  // answer there.
  it.each(topologies)(
    'posts no repeat of an answer the run posted into its thread with postMessage, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ post: ANSWER }, { text: ANSWER }])).toEqual([ANSWER]);
    },
  );

  it.each(topologies)(
    'posts the answer written after a progress note the run posted with postMessage, on %s',
    async (_name, engine, workers, reads) => {
      expect(await run(engine, workers, reads, [{ post: NOTE }, { note: true }, { text: ANSWER }])).toEqual([
        NOTE,
        ANSWER,
      ]);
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
        await run(engine, workers, reads, [{ reply: ANSWER }, { text: ANSWER }], { memoryMovesMessages: true }),
      ).toEqual([ANSWER]);
    },
  );

  // COR-1738: the reply tool finished the streamed post through the request context the model
  // step left it on. A worker rebuilds that context for each step, and the tool step can run on
  // another process, so the tool posted every streamed reply again. The registered tool makes
  // every layout able to run the call.
  it.each(topologies)(
    'shows each streamed reply once, finished where it was streamed, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { reply: ANSWER, final: true }], {
        streamsInto: thread,
        report,
      });

      expect(report.replies).toEqual([{ posted: true }, { posted: true }]);
      expect(thread).toEqual([NOTE, ANSWER].map(text => ({ text, streamed: true, deleted: false })));
    },
  );

  // A streamed reply shows while the model writes it, so it can't also wait for approval. The run's
  // other tools still do.
  it.each(topologies)(
    'posts a streamed reply once without asking approval, and holds the next tool call for it, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [], heldForApproval: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { note: true }], {
        streamsInto: thread,
        report,
        requireToolApproval: true,
      });

      expect(thread).toEqual([{ text: NOTE, streamed: true, deleted: false }]);
      expect(report.replies).toEqual([{ posted: true }]);
      expect(report.heldForApproval).toEqual(['note']);
    },
  );

  // Without streaming nothing shows before the call runs, so a run that requires approval holds the
  // reply like any other tool, as before reply mode finished replies in the model step.
  it.each(topologies)(
    'holds a reply for approval and posts nothing when the adapter does not stream, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [], heldForApproval: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
        streamsInto: thread,
        streaming: false,
        report,
        requireToolApproval: true,
      });

      expect(report.heldForApproval).toEqual([REPLY_TOOL_NAME]);
      expect(thread).toEqual([]);
    },
  );

  it.each(topologies)(
    'posts nothing when the person declines a reply held for approval, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [], heldForApproval: [], denied: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
        streamsInto: thread,
        streaming: false,
        report,
        requireToolApproval: true,
        declinesHeldCall: true,
      });

      expect(report.heldForApproval).toEqual([REPLY_TOOL_NAME]);
      expect(report.denied).toEqual([REPLY_TOOL_NAME]);
      expect(thread).toEqual([]);
    },
  );

  // A reply tool registered without `streaming: true` keeps asking for approval even when the adapter
  // streams, so the model step leaves the reply to its tool call.
  it.each(topologies)(
    'holds the reply of a tool registered without streaming for approval, on %s',
    async (_name, engine, workers, reads) => {
      const report: RunReport = { replies: [], heldForApproval: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
        streamsInto: [],
        toolStreaming: false,
        report,
        requireToolApproval: true,
      });

      expect(report.heldForApproval).toEqual([REPLY_TOOL_NAME]);
      expect(report.replies).toEqual([]);
    },
  );

  // The tool step checks tool authorization (FGA) before it posts. Nothing of a reply may reach the
  // thread before then: a preview of a denied call can't be taken back on every engine.
  const authorization = (allowsReplies: boolean) =>
    ({
      require: async (user: unknown, { resource, permission }: { resource: { type: string; id: string } }) => {
        if (!allowsReplies && resource.id.endsWith(REPLY_TOOL_NAME)) {
          throw new FGADeniedError(user, resource, permission);
        }
      },
    }) as unknown as IFGAProvider;

  it.each(topologies)(
    'shows nothing in the thread when tool authorization denies the reply, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [], errors: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
        streamsInto: thread,
        report,
        fga: authorization(false),
      });

      // A denied tool fails the run on every engine.
      expect(report.errors).toEqual([
        expect.stringContaining('cannot tools:execute on tool:answer-agent:reply_in_thread'),
      ]);
      expect(thread).toEqual([]);
    },
  );

  const allowedReply = async (engine: Engine, workers: readonly string[], reads: boolean) => {
    const thread: ThreadMessage[] = [];
    const report: RunReport = { replies: [], errors: [] };

    await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
      streamsInto: thread,
      report,
      fga: authorization(true),
    });

    expect(report.replies).toEqual([{ posted: true }]);
    expect(thread).toEqual([{ text: NOTE, streamed: false, deleted: false }]);
  };

  it.each(topologies.filter(([, , workers]) => workers.length === 0))(
    'posts the reply once, whole, when tool authorization allows it, on %s',
    async (_name, engine, workers, reads) => allowedReply(engine, workers, reads),
  );

  // A separate bug, the same before this change: a tool step on a worker rebuilds the reply tool
  // from a request context without the run's memory thread, so the tool set up as the docs show
  // can't find its chat thread and fails with "This session is no longer linked to a chat thread."
  // Without tool authorization the model step posts the reply and never needs that lookup.
  it.fails.each(topologies.filter(([, , workers]) => workers.length > 0))(
    'posts the reply once, whole, when tool authorization allows it, on %s',
    async (_name, engine, workers, reads) => allowedReply(engine, workers, reads),
  );

  // The model step waits on Slack to finish a streamed reply. Every engine must hand the run's
  // cancel to that wait, or a post Slack never completes holds the run open. The call stays
  // recorded while the step stops waiting; the durable engines clear it once the run has ended.
  it.each(topologies)(
    'ends a run cancelled while Slack holds a streamed reply open, without posting it again, on %s',
    async (_name, engine, workers, reads) => {
      const posted = await run(engine, workers, reads, [{ reply: ANSWER, final: true }, { text: CLOSING }], {
        streamsInto: [],
        slackHoldsStreams: true,
      });

      expect(posted).toEqual([]);
    },
    10_000,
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
