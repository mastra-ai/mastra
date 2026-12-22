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
import { markNewChannelThread } from '../../../channels/thread-link-processor';
import { resolveChannelRenderContext } from '../../../channels/thread-lookup';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { ProcessInputStepArgs, ProcessOutputStreamArgs, ProcessToolResultArgs } from '../../../processors';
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
  | { replies: string[] }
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
      const replyCall = (id: string, input: string): LanguageModelV2StreamPart[] => [
        ...(streamsReplies
          ? ([
              { type: 'tool-input-start', id, toolName: REPLY_TOOL_NAME },
              { type: 'tool-input-delta', id, delta: input.slice(0, 15) },
              { type: 'tool-input-delta', id, delta: input.slice(15) },
              { type: 'tool-input-end', id },
            ] satisfies LanguageModelV2StreamPart[])
          : []),
        { type: 'tool-call', toolCallId: id, toolName: REPLY_TOOL_NAME, input },
      ];
      const parts: LanguageModelV2StreamPart[] =
        'note' in step
          ? [note(`c${call}`)]
          : 'reply' in step
            ? [
                ...replyCall(
                  `c${call}`,
                  JSON.stringify({
                    text: step.reply,
                    ...(step.final && { final: true }),
                    ...(step.rejected && { threadId: 't' }),
                  }),
                ),
                ...(step.then ? text(step.then) : []),
              ]
            : 'replies' in step
              ? step.replies.flatMap((reply, i) => replyCall(`c${call}-${i}`, JSON.stringify({ text: reply })))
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

/** A message in the chat thread: posted whole, or streamed in as the model wrote it, and how often it was edited. */
type ThreadMessage = { text: string; streamed: boolean; deleted: boolean; edits: number };

/** What each `reply_in_thread` call of a run returned, in order. */
type RunReport = {
  replies: unknown[];
  heldForApproval?: string[];
  errors?: string[];
  denied?: string[];
  /** The run id of each streamed `reply_in_thread` call, as the model step and the tool see it. */
  runIds?: { modelStep: string[]; tool: string[] };
  /** The thread when the run was held for approval. */
  atHold?: ThreadMessage[];
};

const SESSION_LINK = '[Open session](https://app.test/session)';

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
      heldCall,
      newThread = false,
      failEdits = false,
      failsPreviewSave = false,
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
      /** Slack never completes a streamed post, and the person cancels the run once the model has written the call. */
      slackHoldsStreams?: boolean;
      /** Filled with what each `reply_in_thread` call returned. */
      report?: RunReport;
      /** The run asks approval for every tool call, as a host does when its user hasn't allowed tools. */
      requireToolApproval?: boolean;
      /** Tool authorization on every process's server, with the run started by a signed-in user. */
      fga?: IFGAProvider;
      /** With `streamsInto`: whether the adapter streams. */
      streaming?: boolean;
      /** The person approves or declines the call the run is held on. */
      heldCall?: 'approve' | 'decline';
      /** The run came in on a new Slack thread, so its first reply ends with the session link. */
      newThread?: boolean;
      /** Slack refuses to edit messages. */
      failEdits?: boolean;
      /** Saving a streamed reply's message id on the memory thread fails. */
      failsPreviewSave?: boolean;
    } = {},
  ) {
    const storage = new InMemoryStore();
    const pubsub = new SerializingPubSub();
    // Shared like Redis in production: the processes read one run log.
    const cache = new InMemoryServerCache();
    const posted: string[] = [];
    const llm = model([...steps, ...nextRun], !!streamsInto);
    if (failsPreviewSave) {
      const memory = (await storage.getStore('memory'))!;
      const update = memory.updateThreadMetadata.bind(memory);
      vi.spyOn(memory, 'updateThreadMetadata').mockImplementation(args =>
        update({
          ...args,
          update: latest => {
            const changes = args.update(latest);
            const count = (metadata: Record<string, unknown> | undefined) =>
              Object.keys((metadata?.mastra__channelReplyPreviews as object | undefined) ?? {}).length;
            if (changes && count(changes) > count(latest.metadata)) throw new Error('Database unavailable');
            return changes;
          },
        }),
      );
    }
    // Slack message ids are the same on every process.
    const byId = new Map<string, ThreadMessage>();
    const add = (message: ThreadMessage) => {
      streamsInto?.push(message);
      const id = `m${byId.size + 1}`;
      byId.set(id, message);
      return { id, threadId: OWN_THREAD, delete: async () => void (message.deleted = true) };
    };
    let callWritten!: () => void;
    const slackHolding = new Promise<void>(resolve => (callWritten = resolve));
    const instance = (runsSteps: boolean) => {
      const render = {
        platform: 'slack',
        textDisplay: 'hidden',
        streaming: { enabled: !!streamsInto && streaming },
        adapter: {
          async editMessage(threadId: string, id: string, { markdown }: { markdown: string }) {
            if (failEdits) throw new Error('cant_update_message');
            const message = byId.get(id);
            if (threadId !== OWN_THREAD || !message || message.deleted) throw new Error('message_not_found');
            message.text = markdown;
            message.edits++;
            return { id, threadId, raw: {} };
          },
          async deleteMessage(threadId: string, id: string) {
            const message = byId.get(id);
            if (threadId !== OWN_THREAD || !message) throw new Error('message_not_found');
            message.deleted = true;
          },
        },
        chatThread: {
          id: OWN_THREAD,
          async post(content: { markdown: string } | AsyncIterable<string>) {
            if (Symbol.asyncIterator in content) {
              const message: ThreadMessage = { text: '', streamed: true, deleted: false, edits: 0 };
              const sent = add(message);
              for await (const chunk of content) message.text += chunk;
              if (slackHoldsStreams) {
                callWritten();
                return new Promise(() => {});
              }
              return sent;
            }
            const { markdown } = content;
            if (failPosts.includes(markdown)) throw new Error('Slack is unreachable');
            posted.push(markdown);
            return add({ text: markdown, streamed: false, deleted: false, edits: 0 });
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
          ? ({ requestContext }) => {
              const reply = createChannelReplyTool(requestContext, {
                resolveRender,
                ...(newThread ? { link: { label: 'Open session', link: () => 'https://app.test/session' } } : {}),
              });
              const tool = reply[REPLY_TOOL_NAME]!;
              const execute = tool.execute!;
              tool.execute = (input, context) => {
                report?.runIds?.tool.push(context.agent?.runId ?? '');
                return execute(input, context);
              };
              return { ...tools, ...reply };
            }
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
          {
            id: 'run-ids',
            processOutputStream: async ({ part }: ProcessOutputStreamArgs) => {
              if (part.type === 'tool-call' && part.payload.toolName === REPLY_TOOL_NAME) {
                report?.runIds?.modelStep.push(part.runId);
              }
              return part;
            },
          },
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
    if (newThread) markNewChannelThread(requestContext);
    for (const prompt of nextRun.length
      ? ['Make a task list, then write it up.', 'And now?']
      : ['Make a task list, then write it up.']) {
      const output = await agent.stream(prompt, {
        memory: { thread: 'slack-thread', resource: 'team' },
        requestContext,
        ...(requireToolApproval ? { requireToolApproval } : {}),
      });
      // Cancelled once the model has written the call, so the model step is waiting on Slack to end the post.
      if (slackHoldsStreams) void slackHolding.then(() => agent.abortRunStream(output.runId!));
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
            if (report && streamsInto) report.atHold = structuredClone(streamsInto);
            held = chunk.payload.toolCallId;
            break;
          }
        }
      };
      await read(output.fullStream);
      if (heldCall && held) {
        const toolCallId = held;
        held = undefined;
        const decision = {
          runId: output.runId!,
          toolCallId,
          memory: { thread: 'slack-thread', resource: 'team' },
          requestContext,
        };
        // Retried until the run's suspension is saved, which the durable engines do after the chunk.
        const resumed = await vi.waitFor(
          () => (heldCall === 'approve' ? agent.approveToolCall(decision) : agent.declineToolCall(decision)),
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

  const streamed = (text: string, changes: Partial<ThreadMessage> = {}): ThreadMessage => ({
    text,
    streamed: true,
    deleted: false,
    edits: 0,
    ...changes,
  });
  const whole = (text: string): ThreadMessage => ({ text, streamed: false, deleted: false, edits: 0 });

  // COR-1738: the reply tool finished the streamed post through the request context the model
  // step left it on. A worker rebuilds that context for each step, and the tool step can run on
  // another process, so the tool posted every streamed reply again. The model step now saves the
  // message id on the memory thread, keyed by run and call, and the tool adopts it by id.
  it.each(topologies)('shows each streamed reply once, as streamed, on %s', async (_name, engine, workers, reads) => {
    const thread: ThreadMessage[] = [];
    const report: RunReport = { replies: [], runIds: { modelStep: [], tool: [] } };

    await run(engine, workers, reads, [{ reply: NOTE }, { reply: ANSWER, final: true }], {
      streamsInto: thread,
      report,
    });

    expect(report.replies).toEqual([{ posted: true }, { posted: true }]);
    expect(thread).toEqual([streamed(NOTE), streamed(ANSWER)]);
    expect(report.runIds!.tool).toHaveLength(2);
    expect(report.runIds!.tool).toEqual(report.runIds!.modelStep);
  });

  it.each(topologies)(
    'shows two replies the model wrote in one step once each, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [] };

      await run(engine, workers, reads, [{ replies: [NOTE, ANSWER] }, { text: '' }], { streamsInto: thread, report });

      expect(report.replies).toEqual([{ posted: true }, { posted: true }]);
      expect(thread).toEqual([streamed(NOTE), streamed(ANSWER)]);
    },
  );

  // The session link is added once the tool knows the reply is the thread's first, after the stream ended.
  it.each(topologies)(
    'ends the first reply of a new thread with the session link by editing the streamed message, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];

      await run(engine, workers, reads, [{ reply: NOTE }, { reply: ANSWER, final: true }], {
        streamsInto: thread,
        newThread: true,
      });

      expect(thread).toEqual([streamed(`${NOTE}\n\n${SESSION_LINK}`, { edits: 1 }), streamed(ANSWER)]);
    },
  );

  it.each(topologies)(
    'replaces the streamed message with the reply posted whole when Slack refuses the edit, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];

      await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
        streamsInto: thread,
        newThread: true,
        failEdits: true,
      });

      expect(thread).toEqual([streamed(NOTE, { deleted: true }), whole(`${NOTE}\n\n${SESSION_LINK}`)]);
    },
  );

  it.each(topologies)(
    'leaves nothing in the thread when the reply cannot be posted, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
        streamsInto: thread,
        report,
        newThread: true,
        failEdits: true,
        failPosts: [`${NOTE}\n\n${SESSION_LINK}`],
      });

      expect(report.replies).toEqual([{ error: expect.anything() }]);
      expect(thread).toEqual([streamed(NOTE, { deleted: true })]);
    },
  );

  it.each(topologies)(
    'takes back the streamed reply of a call the tool refused, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [] };

      await run(engine, workers, reads, [{ reply: NOTE, rejected: true }, { text: '' }], {
        streamsInto: thread,
        report,
      });

      expect(report.replies).toEqual([expect.objectContaining({ error: true })]);
      expect(thread).toEqual([streamed(NOTE, { deleted: true })]);
    },
  );

  // Without the saved id, no process could find the streamed message again.
  it.each(topologies)(
    'posts the reply whole when its streamed message could not be saved, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
        streamsInto: thread,
        report,
        failsPreviewSave: true,
      });

      expect(report.replies).toEqual([{ posted: true }]);
      expect(thread).toEqual([streamed(NOTE, { deleted: true }), whole(NOTE)]);
    },
  );

  // Approval runs in the tool step, after the reply streamed, as it does for every tool.
  // Known limit, accepted: with two workers the tool step that holds the call runs on a worker that
  // did not run the model step. The approval chunk reaches the output processors there with neither
  // the run's memory thread nor its message list, so the saved preview can't be found and stays shown
  // while the call is held. Once approved, the tool adopts it; once declined, the run's end deletes it.
  const takenBackWhileHeld = (workers: readonly string[]) => workers.length < 2;

  it.each(topologies)(
    'takes back a streamed reply held for approval, and posts it once approved, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [], heldForApproval: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
        streamsInto: thread,
        report,
        requireToolApproval: true,
        heldCall: 'approve',
      });

      expect(report.heldForApproval).toEqual([REPLY_TOOL_NAME]);
      expect(report.replies).toEqual([{ posted: true }]);
      if (takenBackWhileHeld(workers)) {
        expect(report.atHold).toEqual([streamed(NOTE, { deleted: true })]);
        expect(thread).toEqual([streamed(NOTE, { deleted: true }), whole(NOTE)]);
      } else {
        expect(report.atHold).toEqual([streamed(NOTE)]);
        expect(thread).toEqual([streamed(NOTE)]);
      }
    },
  );

  it.each(topologies)(
    'takes back a streamed reply held for approval and posts nothing once declined, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [], heldForApproval: [], denied: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
        streamsInto: thread,
        report,
        requireToolApproval: true,
        heldCall: 'decline',
      });

      expect(report.atHold).toEqual([streamed(NOTE, { deleted: takenBackWhileHeld(workers) })]);
      expect(report.denied).toEqual([REPLY_TOOL_NAME]);
      expect(thread).toEqual([streamed(NOTE, { deleted: true })]);
    },
  );

  // Without streaming nothing shows before the call runs.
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
        heldCall: 'decline',
      });

      expect(report.heldForApproval).toEqual([REPLY_TOOL_NAME]);
      expect(report.denied).toEqual([REPLY_TOOL_NAME]);
      expect(thread).toEqual([]);
    },
  );

  // Tool authorization (FGA) runs in the tool step, after the reply streamed, as it does for every tool.
  const authorization = (allowsReplies: boolean) =>
    ({
      require: async (user: unknown, { resource, permission }: { resource: { type: string; id: string } }) => {
        if (!allowsReplies && resource.id.endsWith(REPLY_TOOL_NAME)) {
          throw new FGADeniedError(user, resource, permission);
        }
      },
    }) as unknown as IFGAProvider;

  it.each(topologies)(
    'takes back a streamed reply when tool authorization denies it, on %s',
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
      // The plain agent fails the run without passing an error or finish chunk, or the run's result,
      // through the output processors, so nothing takes the reply back. The same as before this change.
      expect(thread).toEqual([streamed(NOTE, { deleted: engine !== 'plain' })]);
    },
  );

  // A tool step on a worker rebuilds the reply tool from a request context without the run's memory
  // thread. The tool set up as the docs show used to fail there with "This session is no longer
  // linked to a chat thread."
  it.each(topologies)(
    'streams the reply once when tool authorization allows it, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];
      const report: RunReport = { replies: [], errors: [] };

      await run(engine, workers, reads, [{ reply: NOTE }, { text: '' }], {
        streamsInto: thread,
        report,
        fga: authorization(true),
      });

      expect(report.replies).toEqual([{ posted: true }]);
      expect(thread).toEqual([streamed(NOTE)]);
    },
  );

  // The model step waits on Slack to end a streamed reply. Every engine must hand the run's
  // cancel to that wait, or a post Slack never completes holds the run open.
  it.each(topologies)(
    'ends a run cancelled while Slack holds a streamed reply open, on %s',
    async (_name, engine, workers, reads) => {
      const thread: ThreadMessage[] = [];

      await run(engine, workers, reads, [{ reply: ANSWER, final: true }, { text: CLOSING }], {
        streamsInto: thread,
        slackHoldsStreams: true,
      });

      // Slack never ends the streamed post here, so nothing can delete it. Known limit, accepted: with
      // two workers the cancel stops only the model step's wait. The run goes on to the tool step on
      // the other worker, which finds no saved message and posts the reply whole.
      expect(thread).toEqual(workers.length >= 2 ? [streamed(ANSWER), whole(ANSWER)] : [streamed(ANSWER)]);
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
