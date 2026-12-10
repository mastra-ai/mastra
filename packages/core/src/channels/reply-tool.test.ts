import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Agent } from '../agent';
import { MessageList } from '../agent/message-list';
import type { IFGAProvider } from '../auth/ee/interfaces/fga';
import { takeEndRunAfterStep } from '../loop/shared/tool-ended-run';
import { Mastra } from '../mastra';
import type { ProcessInputStepArgs } from '../processors';
import { RequestContext } from '../request-context';
import { InMemoryStore } from '../storage';
import { RunFenceConflictError } from '../storage/run-fencing';
import { createTool } from '../tools';

import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from './output-processor';
import { ChannelReplyModeProcessor } from './reply-mode';
import {
  AGENT_REPLY_TOOL_KEY,
  ChannelReplyStreamProcessor,
  createChannelReplyTool,
  partialStringField,
  REPLY_TOOL_NAME,
} from './reply-tool';
import type { ChannelReplyOptions } from './reply-tool';
import { MastraStateAdapter } from './state-adapter';
import { markNewChannelThread } from './thread-link-processor';

const SESSION_URL = '${SESSION_URL}';
const link: ChannelReplyOptions['link'] = { label: 'Open session ↗', link: () => SESSION_URL };

/** Rebuilds the thread from the run's thread id, as a host with an attached controller does. */
function rebuildFrom(
  buildRenderContextForThread: (threadId: string) => Promise<unknown>,
): ChannelReplyOptions['resolveRender'] {
  return async requestContext =>
    (requestContext.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY) as never) ??
    ((await buildRenderContextForThread((requestContext.get('controller') as { threadId: string }).threadId)) as never);
}

/** The thread the run came in on, nothing else. */
const stashed = rebuildFrom(async () => undefined);

type ReplyTool = {
  inputSchema: { safeParse: (input: unknown) => { success: boolean } };
  execute: (input: { text: string; final?: boolean }, ctx: Record<string, unknown>) => Promise<unknown>;
};

function channelRun({
  textDisplay = 'hidden' as 'hidden' | 'show' | null,
  streaming = true,
  post = vi.fn(async () => ({})),
} = {}) {
  const requestContext = new RequestContext();
  requestContext.set('channel', { platform: 'slack', isDM: false });
  requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, {
    platform: 'slack',
    ...(textDisplay ? { textDisplay } : {}),
    streaming: { enabled: streaming },
    chatThread: { id: 'slack:C1:1', post },
  });
  requestContext.set('controller', {
    threadId: 'thread-1',
    sessionId: 'session-1',
    resourceId: 'resource-1',
    getState: () => ({ factoryProjectId: 'factory-1' }),
  });
  return { requestContext, post };
}

/** The agent a run belongs to, registered on a Mastra, as every engine hands it to output processors. */
function runAgent(fga?: IFGAProvider) {
  const agent = new Agent({ id: 'agent', name: 'Agent', instructions: 'Reply.', model: 'openai/gpt-4o-mini' });
  new Mastra({ agents: { agent }, logger: false, ...(fga ? { server: { fga } } : {}) });
  return agent;
}

const channelAgent = runAgent();

async function replyTool(requestContext: RequestContext): Promise<ReplyTool> {
  const tool = createChannelReplyTool(requestContext, { link, resolveRender: stashed })[REPLY_TOOL_NAME];
  expect(tool).toBeDefined();
  return tool as unknown as ReplyTool;
}

/** Parts of a run's step, as `result.steps` records them on every engine. */
type StepPart = Record<string, unknown>;
const said = (text: string): StepPart => ({ type: 'text', text });
const called = (toolCallId: string, toolName: string, input: unknown = {}): StepPart => ({
  type: 'tool-call',
  toolCallId,
  toolName,
  input,
});
const returned = (toolCallId: string, toolName: string, value: unknown): StepPart => ({
  type: 'tool-result',
  toolCallId,
  toolName,
  output: { type: 'json', value },
});
const threw = (toolCallId: string, toolName: string, error: string): StepPart => ({
  type: 'tool-error',
  toolCallId,
  toolName,
  error,
});

/** Ends a run whose steps hold these parts. */
function finishRun(
  processor: ChannelReplyStreamProcessor,
  requestContext: RequestContext,
  steps: StepPart[][],
  finishReason = 'stop',
) {
  return processor.processOutputResult({
    messageList: {},
    requestContext,
    result: { text: '', usage: {}, finishReason, steps: steps.map(content => ({ content })) },
  } as any);
}

describe('reply_in_thread', () => {
  it('posts the text into the thread the run came from', async () => {
    const { requestContext, post } = channelRun();
    const tool = await replyTool(requestContext);

    await expect(tool.execute({ text: 'On it — running the tests.' }, {})).resolves.toEqual({ posted: true });

    expect(post).toHaveBeenCalledWith({ markdown: 'On it — running the tests.' });
  });

  it('takes only non-blank text', async () => {
    const tool = await replyTool(channelRun().requestContext);

    expect(tool.inputSchema.safeParse({ text: 'hi' }).success).toBe(true);
    expect(tool.inputSchema.safeParse({}).success).toBe(false);
    expect(tool.inputSchema.safeParse({ text: '   ' }).success).toBe(false);
    expect(tool.inputSchema.safeParse({ text: 'hi', staySilent: true }).success).toBe(false);
  });

  it('ends the first reply of a new session with the session link, and only the first', async () => {
    const { requestContext, post } = channelRun();
    markNewChannelThread(requestContext);
    const tool = await replyTool(requestContext);

    await tool.execute({ text: 'On it.' }, {});
    await tool.execute({ text: 'Done.' }, {});

    expect(post).toHaveBeenNthCalledWith(1, {
      markdown: `On it.\n\n[Open session ↗](${SESSION_URL})`,
    });
    expect(post).toHaveBeenNthCalledWith(2, { markdown: 'Done.' });
  });

  it('keeps the session link for the retry when the first post fails', async () => {
    const post = vi.fn().mockRejectedValueOnce(new Error('rate_limited')).mockResolvedValue({});
    const { requestContext } = channelRun({ post });
    markNewChannelThread(requestContext);
    const tool = await replyTool(requestContext);

    await expect(tool.execute({ text: 'On it.' }, {})).rejects.toThrow('rate_limited');
    await tool.execute({ text: 'On it.' }, {});

    expect(post).toHaveBeenLastCalledWith({
      markdown: `On it.\n\n[Open session ↗](${SESSION_URL})`,
    });
  });

  it('puts the session link on only one of two overlapping first replies', async () => {
    let land!: () => void;
    const post = vi
      .fn()
      .mockImplementationOnce(() => new Promise(resolve => (land = () => resolve({}))))
      .mockResolvedValue({});
    const { requestContext } = channelRun({ post });
    markNewChannelThread(requestContext);
    const tool = await replyTool(requestContext);

    const first = tool.execute({ text: 'On it.' }, {});
    await tool.execute({ text: 'Also checking CI.' }, {});
    land();
    await first;
    await tool.execute({ text: 'Done.' }, {});

    const linked = post.mock.calls.filter(([arg]) => (arg as { markdown: string }).markdown.includes(SESSION_URL));
    expect(linked).toEqual([[{ markdown: `On it.\n\n[Open session ↗](${SESSION_URL})` }]]);
  });

  it('hands the session link to the next reply when an overlapping first reply fails', async () => {
    let fail!: () => void;
    const post = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error('rate_limited')))))
      .mockResolvedValue({});
    const { requestContext } = channelRun({ post });
    markNewChannelThread(requestContext);
    const tool = await replyTool(requestContext);

    const first = tool.execute({ text: 'On it.' }, {});
    await tool.execute({ text: 'Also checking CI.' }, {});
    fail();
    await expect(first).rejects.toThrow('rate_limited');
    await tool.execute({ text: 'Done.' }, {});
    await tool.execute({ text: 'Anything else?' }, {});

    expect(post).toHaveBeenNthCalledWith(2, { markdown: 'Also checking CI.' });
    expect(post).toHaveBeenNthCalledWith(3, { markdown: `Done.\n\n[Open session ↗](${SESSION_URL})` });
    expect(post).toHaveBeenNthCalledWith(4, { markdown: 'Anything else?' });
  });

  it('leaves the link off follow-ups in an existing session', async () => {
    const { requestContext, post } = channelRun();
    const tool = await replyTool(requestContext);

    await tool.execute({ text: 'Done.' }, {});

    expect(post).toHaveBeenCalledWith({ markdown: 'Done.' });
  });

  it('posts into a Slack session thread on a run with no inbound message, like a web prompt or a woken run', async () => {
    const post = vi.fn(async () => ({}));
    const requestContext = new RequestContext();
    requestContext.set('controller', { threadId: 'thread-1', sessionId: 'session-1', resourceId: 'resource-1' });
    const buildRenderContextForThread = vi.fn(async (threadId: string) =>
      threadId === 'thread-1' ? { platform: 'slack', textDisplay: 'hidden', chatThread: { post } } : null,
    );
    const tool = createChannelReplyTool(requestContext, {
      link,
      resolveRender: rebuildFrom(buildRenderContextForThread),
    })[REPLY_TOOL_NAME] as unknown as ReplyTool;

    await tool.execute({ text: 'The build finished: all green.' }, {});

    expect(post).toHaveBeenCalledWith({ markdown: 'The build finished: all green.' });
  });
});

describe('reply_in_thread run again for the same call', () => {
  // A memory thread in a store every "process" shares, as Postgres or LibSQL is.
  async function sharedThread() {
    const storage = new InMemoryStore();
    const memory = (await storage.getStore('memory'))!;
    await memory.saveThread({
      thread: { id: 'thread-1', resourceId: 'resource-1', title: 't', createdAt: new Date(), updatedAt: new Date() },
    });
    const mastra = { getStorage: () => storage, getLogger: () => undefined };
    const call = (toolCallId: string, runId = 'run-1') => ({
      mastra,
      agent: { toolCallId, runId, threadId: 'thread-1', resourceId: 'resource-1' },
    });
    return { memory, call };
  }

  it('posts once when the tool step runs again, on this process or another', async () => {
    const { call } = await sharedThread();
    const { requestContext, post } = channelRun({ streaming: false });

    await expect((await replyTool(requestContext)).execute({ text: 'On it.' }, call('call-1'))).resolves.toEqual({
      posted: true,
    });
    // The retry: a tool rebuilt from a fresh request context, as another worker builds it.
    const elsewhere = channelRun({ streaming: false, post });
    await expect(
      (await replyTool(elsewhere.requestContext)).execute({ text: 'On it.' }, call('call-1')),
    ).resolves.toEqual({ posted: true });

    expect(post).toHaveBeenCalledTimes(1);
  });

  it('posts once when the bot subscribes to the Slack thread while the call is being recorded', async () => {
    const { memory, call } = await sharedThread();
    await memory.patchThread({
      id: 'thread-1',
      metadata: { channel_platform: 'slack', channel_externalThreadId: 'slack:C1:1' },
    });
    const state = new MastraStateAdapter(memory);
    const { requestContext, post } = channelRun({ streaming: false });
    const tool = await replyTool(requestContext);
    await tool.execute({ text: 'On it.' }, call('call-0'));

    // The reply lands between the adapter finding the thread and updating its subscription.
    const listThreads = memory.listThreads.bind(memory);
    vi.spyOn(memory, 'listThreads').mockImplementationOnce(async args => {
      const found = await listThreads(args);
      await tool.execute({ text: 'Done.' }, call('call-1'));
      return found;
    });
    await state.subscribe('slack:C1:1');
    // A retry of the same call, as another worker runs it.
    const elsewhere = channelRun({ streaming: false, post });
    await (await replyTool(elsewhere.requestContext)).execute({ text: 'Done.' }, call('call-1'));

    expect(post.mock.calls).toEqual([[{ markdown: 'On it.' }], [{ markdown: 'Done.' }]]);
    expect(await state.isSubscribed('slack:C1:1')).toBe(true);
  });

  it('posts again when the first attempt failed to post', async () => {
    const { call } = await sharedThread();
    const post = vi.fn().mockRejectedValueOnce(new Error('rate_limited')).mockResolvedValue({});
    const { requestContext } = channelRun({ streaming: false, post });
    const tool = await replyTool(requestContext);

    await expect(tool.execute({ text: 'On it.' }, call('call-1'))).rejects.toThrow('rate_limited');
    await tool.execute({ text: 'On it.' }, call('call-1'));

    expect(post).toHaveBeenCalledTimes(2);
  });

  it('posts again when the first attempt failed before posting, while building the thread link', async () => {
    const { call } = await sharedThread();
    const { requestContext, post } = channelRun({ streaming: false });
    markNewChannelThread(requestContext);
    const flaky = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('link failed');
      })
      .mockReturnValue(SESSION_URL);
    const tool = createChannelReplyTool(requestContext, { link: { link: flaky }, resolveRender: stashed })[
      REPLY_TOOL_NAME
    ] as unknown as ReplyTool;

    await expect(tool.execute({ text: 'On it.' }, call('call-1'))).rejects.toThrow('link failed');
    await tool.execute({ text: 'On it.' }, call('call-1'));

    expect(post).toHaveBeenCalledTimes(1);
  });

  it('retries releasing a failed attempt, so a later retry still posts', async () => {
    const { call, memory } = await sharedThread();
    // The reply reminder's clock for this run, from before the call.
    const earlier = { runId: 'run-1', quietSince: Date.now() - 60_000 };
    await memory.patchThread({ id: 'thread-1', metadata: { mastra__channelReplyClock: earlier } });
    const update = memory.updateThreadMetadata.bind(memory);
    const spy = vi.spyOn(memory, 'updateThreadMetadata');
    // The claim goes through; the first two releases hit a storage blip.
    spy
      .mockImplementationOnce(update)
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockRejectedValueOnce(new Error('connection reset'));
    spy.mockImplementation(update);
    const post = vi.fn().mockRejectedValueOnce(new Error('rate_limited')).mockResolvedValue({});
    const { requestContext } = channelRun({ streaming: false, post });
    const tool = await replyTool(requestContext);

    await expect(tool.execute({ text: 'On it.' }, call('call-1'))).rejects.toThrow('rate_limited');
    // Nothing posted, so the reminder still counts from before the call.
    expect((await memory.getThreadById({ threadId: 'thread-1' }))?.metadata).toEqual({
      mastra__channelReplies: [],
      mastra__channelReplyClock: earlier,
    });
    await tool.execute({ text: 'On it.' }, call('call-1'));

    expect(post).toHaveBeenCalledTimes(2);
  });

  it('keeps a reminder clock moved on by another reply while a failed post was in flight', async () => {
    const { call, memory } = await sharedThread();
    await memory.patchThread({
      id: 'thread-1',
      metadata: { mastra__channelReplyClock: { runId: 'run-1', quietSince: Date.now() - 60_000 } },
    });
    let fail!: () => void;
    const post = vi
      .fn()
      .mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error('rate_limited')))))
      .mockResolvedValue({});
    const { requestContext } = channelRun({ streaming: false, post });
    const tool = await replyTool(requestContext);
    const clock = async () =>
      (await memory.getThreadById({ threadId: 'thread-1' }))?.metadata?.mastra__channelReplyClock as {
        quietSince: number;
      };

    const first = tool.execute({ text: 'On it.' }, call('call-1'));
    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    const newer = { runId: 'run-1', quietSince: (await clock()).quietSince + 1 };
    await memory.updateThreadMetadata({ id: 'thread-1', update: () => ({ mastra__channelReplyClock: newer }) });
    fail();
    await expect(first).rejects.toThrow('rate_limited');

    expect(await clock()).toEqual(newer);
  });

  it('logs an error when a failed attempt cannot be released', async () => {
    const { call, memory } = await sharedThread();
    const error = vi.fn();
    const update = memory.updateThreadMetadata.bind(memory);
    vi.spyOn(memory, 'updateThreadMetadata')
      .mockImplementationOnce(update)
      .mockRejectedValue(new Error('connection reset'));
    const post = vi.fn().mockRejectedValueOnce(new Error('rate_limited'));
    const { requestContext } = channelRun({ streaming: false, post });
    const ctx = call('call-1');
    const tool = await replyTool(requestContext);

    await expect(
      tool.execute({ text: 'On it.' }, { ...ctx, mastra: { ...ctx.mastra, getLogger: () => ({ error }) } }),
    ).rejects.toThrow('rate_limited');

    expect(error).toHaveBeenCalledWith(expect.stringContaining('could not release'), expect.anything());
  });

  it("clears a finished run's claims, and keeps them while it is suspended", async () => {
    const { call, memory } = await sharedThread();
    const { requestContext } = channelRun({ streaming: false });
    requestContext.set('MastraMemory', { thread: { id: 'thread-1' }, resourceId: 'resource-1' });
    const tool = await replyTool(requestContext);
    await tool.execute({ text: 'On it.' }, call('call-1'));
    await tool.execute({ text: 'Other run.' }, call('call-9', 'run-2'));
    const processor = new ChannelReplyStreamProcessor(
      stashed,
      () => false,
      async () => memory,
    );
    const steps = [
      [called('call-1', REPLY_TOOL_NAME, { text: 'On it.' }), returned('call-1', REPLY_TOOL_NAME, { posted: true })],
    ];
    const claims = async () => (await memory.getThreadById({ threadId: 'thread-1' }))?.metadata?.mastra__channelReplies;

    await finishRun(processor, requestContext, steps, 'suspended');
    expect(await claims()).toEqual(['run-1:call-1', 'run-2:call-9']);

    await finishRun(processor, requestContext, steps);
    expect(await claims()).toEqual(['run-2:call-9']);
  });

  it("doesn't post from a worker that no longer owns the run", async () => {
    const { call, memory } = await sharedThread();
    const conflict = new RunFenceConflictError(
      { runId: 'run-1', generation: 1, ownerId: 'worker-a' } as never,
      'updateThreadMetadata',
    );
    vi.spyOn(memory, 'updateThreadMetadata').mockRejectedValueOnce(conflict);
    const { requestContext, post } = channelRun({ streaming: false });

    await expect((await replyTool(requestContext)).execute({ text: 'On it.' }, call('call-1'))).rejects.toBe(conflict);
    expect(post).not.toHaveBeenCalled();
  });

  it('still posts when the call could not be recorded for another reason', async () => {
    const { call, memory } = await sharedThread();
    vi.spyOn(memory, 'updateThreadMetadata').mockRejectedValueOnce(new Error('connection reset'));
    const { requestContext, post } = channelRun({ streaming: false });

    await (await replyTool(requestContext)).execute({ text: 'On it.' }, call('call-1'));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('posts every distinct call, including one from another run that reuses the call id', async () => {
    const { call, memory } = await sharedThread();
    const { requestContext, post } = channelRun({ streaming: false });
    const tool = await replyTool(requestContext);

    await tool.execute({ text: 'On it.' }, call('call-1'));
    await tool.execute({ text: 'Done.' }, call('call-2'));
    await tool.execute({ text: 'Again.' }, call('call-1', 'run-2'));

    expect(post).toHaveBeenCalledTimes(3);
    expect((await memory.getThreadById({ threadId: 'thread-1' }))?.metadata).toEqual({
      mastra__channelReplies: ['run-1:call-1', 'run-1:call-2', 'run-2:call-1'],
      mastra__channelReplyClock: expect.any(Object),
    });
  });

  // COR-1739: the reply reminder reads this clock on every worker of the run.
  it('restarts the reply reminder clock for a new reply, and not for a retry of one that posted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
      const { call, memory } = await sharedThread();
      const { requestContext } = channelRun({ streaming: false });
      const tool = await replyTool(requestContext);
      const clock = async () =>
        (await memory.getThreadById({ threadId: 'thread-1' }))?.metadata?.mastra__channelReplyClock;

      await tool.execute({ text: 'On it.' }, call('call-1'));
      const posted = Date.now();
      expect(await clock()).toEqual({ runId: 'run-1', quietSince: posted });

      vi.setSystemTime(posted + 60_000);
      await tool.execute({ text: 'On it.' }, call('call-1'));
      expect(await clock()).toEqual({ runId: 'run-1', quietSince: posted });
    } finally {
      vi.useRealTimers();
    }
  });

  it('deletes the streamed preview of a call an earlier attempt already posted', async () => {
    const { call } = await sharedThread();
    const remove = vi.fn(async () => {});
    const post = vi.fn(async (message: unknown) => {
      if (typeof message === 'object' && message && Symbol.asyncIterator in message) {
        for await (const _ of message as AsyncIterable<string>);
      }
      return { delete: remove };
    });
    const first = channelRun({ post: post as never });
    await (await replyTool(first.requestContext)).execute({ text: 'On it.' }, call('call-1'));

    const retry = channelRun({ post: post as never });
    const processor = new ChannelReplyStreamProcessor(stashed);
    const state: Record<string, unknown> = {};
    const chunk = (type: string, payload: Record<string, unknown>) =>
      processor.processOutputStream({
        part: { type, runId: 'run-1', from: 'AGENT', payload } as never,
        streamParts: [],
        state,
        requestContext: retry.requestContext,
        agent: channelAgent,
        abort: (() => {
          throw new Error('abort');
        }) as never,
      } as never);
    await chunk('tool-call-input-streaming-start', { toolCallId: 'call-1', toolName: REPLY_TOOL_NAME });
    await chunk('tool-call-delta', { toolCallId: 'call-1', argsTextDelta: '{"text":"On it.' });
    await (await replyTool(retry.requestContext)).execute({ text: 'On it.' }, call('call-1'));

    expect(post).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  describe('the session link of a new thread', () => {
    const withLink = (text: string) => ({ markdown: `${text}\n\n[Open session ↗](${SESSION_URL})` });

    /** A new channel thread's run as one process sees it, with its own request context. */
    function newThreadRun(post: ReturnType<typeof vi.fn> = vi.fn(async () => ({}))) {
      const run = channelRun({ streaming: false, post: post as never });
      markNewChannelThread(run.requestContext);
      return run;
    }

    // The evented engine builds the tools again from a request context rebuilt on each
    // process (and on each cold tool step), so every build had its own "linked" flag and
    // one run put the link under nine replies.
    it('goes on one reply when tools built on different processes reply in the same thread', async () => {
      const { call, memory } = await sharedThread();
      const post = vi.fn(async () => ({}));
      const here = newThreadRun(post);
      const elsewhere = newThreadRun(post);

      await (await replyTool(here.requestContext)).execute({ text: 'On it.' }, call('call-1'));
      await (await replyTool(elsewhere.requestContext)).execute({ text: 'Done.' }, call('call-2'));

      expect(post.mock.calls).toEqual([[withLink('On it.')], [{ markdown: 'Done.' }]]);
      expect((await memory.getThreadById({ threadId: 'thread-1' }))?.metadata?.mastra__channelThreadLinked).toBe(
        'run-1:call-1',
      );
    });

    it('goes on the next reply, on any process, when the reply that took it fails to post', async () => {
      const { call, memory } = await sharedThread();
      const failing = newThreadRun(vi.fn().mockRejectedValueOnce(new Error('rate_limited')));
      const elsewhere = newThreadRun();

      await expect(
        (await replyTool(failing.requestContext)).execute({ text: 'All green.', final: true }, call('call-1')),
      ).rejects.toThrow('rate_limited');
      expect((await memory.getThreadById({ threadId: 'thread-1' }))?.metadata?.mastra__channelThreadLinked).toBeFalsy();
      await (await replyTool(elsewhere.requestContext)).execute({ text: 'All green.' }, call('call-2'));

      expect(elsewhere.post.mock.calls).toEqual([[withLink('All green.')]]);
    });

    it('still goes on a later reply of a process that saw another reply holding it, once that reply fails', async () => {
      const { call } = await sharedThread();
      let fail!: () => void;
      const slow = newThreadRun(
        vi.fn().mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error('timeout'))))),
      );
      const elsewhere = newThreadRun();
      const elsewhereTool = await replyTool(elsewhere.requestContext);

      const first = (await replyTool(slow.requestContext)).execute({ text: 'On it.' }, call('call-1'));
      await vi.waitFor(() => expect(slow.post).toHaveBeenCalled());
      await elsewhereTool.execute({ text: 'Also checking CI.' }, call('call-2'));
      fail();
      await expect(first).rejects.toThrow('timeout');
      await elsewhereTool.execute({ text: 'Done.' }, call('call-3'));

      expect(elsewhere.post.mock.calls).toEqual([[{ markdown: 'Also checking CI.' }], [withLink('Done.')]]);
    });

    it('is not posted again by a retry of the reply that carried it, nor by later replies on that process', async () => {
      const { call } = await sharedThread();
      const first = newThreadRun();
      const retry = newThreadRun();
      const retryTool = await replyTool(retry.requestContext);

      await (await replyTool(first.requestContext)).execute({ text: 'On it.' }, call('call-1'));
      await retryTool.execute({ text: 'On it.' }, call('call-1'));
      await retryTool.execute({ text: 'Done.' }, call('call-2'));

      expect(first.post.mock.calls).toEqual([[withLink('On it.')]]);
      expect(retry.post.mock.calls).toEqual([[{ markdown: 'Done.' }]]);
    });

    it('is not posted again after the run ends and a later run replies in the same thread', async () => {
      const { call, memory } = await sharedThread();
      const first = newThreadRun();
      first.requestContext.set('MastraMemory', { thread: { id: 'thread-1' }, resourceId: 'resource-1' });
      await (await replyTool(first.requestContext)).execute({ text: 'On it.' }, call('call-1'));
      const processor = new ChannelReplyStreamProcessor(
        stashed,
        () => false,
        async () => memory,
      );

      await finishRun(processor, first.requestContext, [
        [called('call-1', REPLY_TOOL_NAME, { text: 'On it.' }), returned('call-1', REPLY_TOOL_NAME, { posted: true })],
      ]);
      expect((await memory.getThreadById({ threadId: 'thread-1' }))?.metadata).toMatchObject({
        mastra__channelReplies: [],
        mastra__channelThreadLinked: 'run-1:call-1',
      });
      // Two mentions before the bot subscribes both start a run marked as a new thread.
      const later = newThreadRun();
      await (await replyTool(later.requestContext)).execute({ text: 'Again.' }, call('call-1', 'run-2'));

      expect(first.post.mock.calls).toEqual([[withLink('On it.')]]);
      expect(later.post.mock.calls).toEqual([[{ markdown: 'Again.' }]]);
    });

    // The link is built before the call is recorded, so a retry reaches the link callback before it
    // learns the call already posted. A callback that throws there failed a reply that was out,
    // and a final one no longer ended the run.
    it('skips a retry of a posted final reply even when the link cannot be built', async () => {
      const { call } = await sharedThread();
      const first = newThreadRun();
      await (await replyTool(first.requestContext)).execute({ text: 'Done.', final: true }, call('call-1'));
      const retry = newThreadRun();
      const broken = createChannelReplyTool(retry.requestContext, {
        link: {
          link: () => {
            throw new Error('link failed');
          },
        },
        resolveRender: stashed,
      })[REPLY_TOOL_NAME] as unknown as ReplyTool;

      await expect(
        broken.execute({ text: 'Done.', final: true }, { ...call('call-1'), requestContext: retry.requestContext }),
      ).resolves.toEqual({ posted: true });

      expect(retry.post).not.toHaveBeenCalled();
      expect(takeEndRunAfterStep(retry.requestContext)).toBe(true);
    });

    it('goes on a reply that started while the reply holding it was still posting, once that one fails', async () => {
      const { call, memory } = await sharedThread();
      let fail!: () => void;
      const post = vi
        .fn()
        .mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error('rate_limited')))))
        .mockResolvedValue({});
      const { requestContext } = newThreadRun(post);
      const tool = await replyTool(requestContext);

      const first = tool.execute({ text: 'On it.' }, call('call-1'));
      await vi.waitFor(() => expect(post).toHaveBeenCalled());
      // The first reply fails after the second started and before the second's call is recorded.
      const update = memory.updateThreadMetadata.bind(memory);
      vi.spyOn(memory, 'updateThreadMetadata').mockImplementationOnce(async args => {
        fail();
        await expect(first).rejects.toThrow('rate_limited');
        return update(args);
      });
      await tool.execute({ text: 'Done.' }, call('call-2'));

      expect(post).toHaveBeenLastCalledWith(withLink('Done.'));
    });
  });
});

describe('partialStringField', () => {
  it('decodes a string field that is still being written', () => {
    expect(partialStringField('{"te', 'text')).toBeUndefined();
    expect(partialStringField('{"text": "Hel', 'text')).toBe('Hel');
    expect(partialStringField('{"text":"line\\nnext \\"q\\" \\u00e9', 'text')).toBe('line\nnext "q" é');
    expect(partialStringField('{"text":"done"}', 'text')).toBe('done');
  });

  it('stops before an escape that is cut off', () => {
    expect(partialStringField('{"text":"a\\', 'text')).toBe('a');
    expect(partialStringField('{"text":"a\\u00', 'text')).toBe('a');
  });
});

describe('streaming reply_in_thread into the thread', () => {
  /** A Slack thread whose post reads a streamed message chunk by chunk, like chat SDK's native streaming. */
  function streamingThread({ fail = false } = {}) {
    const streamed: string[] = [];
    const whole: unknown[] = [];
    const deleted: string[] = [];
    const post = vi.fn(async (message: unknown) => {
      if (typeof message === 'object' && message !== null && Symbol.asyncIterator in message) {
        let text = '';
        for await (const chunk of message as AsyncIterable<string>) {
          streamed.push(chunk);
          text += chunk;
          if (fail) throw new Error('stream rejected');
        }
        return { delete: async () => void deleted.push(text) };
      }
      whole.push(message);
      return { delete: async () => {} };
    });
    return { post, streamed, whole, deleted };
  }

  const chunk = (type: string, payload: Record<string, unknown>) =>
    ({ type, runId: 'r', from: 'AGENT', payload }) as any;
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));

  async function feed(
    requestContext: RequestContext,
    argsDeltas: string[],
    options: Partial<ChannelReplyOptions> = {},
  ) {
    const processor = new ChannelReplyStreamProcessor(options.resolveRender ?? stashed);
    const state: Record<string, unknown> = {};
    const run = (part: unknown) =>
      processor.processOutputStream({ part, state, requestContext, agent: channelAgent } as any);
    await run(chunk('tool-call-input-streaming-start', { toolCallId: 'call-1', toolName: REPLY_TOOL_NAME }));
    for (const delta of argsDeltas) {
      await run(chunk('tool-call-delta', { toolCallId: 'call-1', argsTextDelta: delta }));
      await tick();
    }
    return run;
  }

  it('shows the text while the model writes it, then finishes the same post with the session link', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ post: thread.post });
    markNewChannelThread(requestContext);
    const tool = await replyTool(requestContext);

    await feed(requestContext, ['{"text": "Hello', ' there', ', Caleb', '!"}']);
    // Visible before the tool call completes.
    expect(thread.streamed.join('')).toBe('Hello there, Caleb!');

    await expect(tool.execute({ text: 'Hello there, Caleb!' }, { agent: { toolCallId: 'call-1' } })).resolves.toEqual({
      posted: true,
    });
    expect(thread.post).toHaveBeenCalledTimes(1);
    expect(thread.streamed.join('')).toBe(`Hello there, Caleb!\n\n[Open session ↗](${SESSION_URL})`);
  });

  it('streams on a run with no inbound message, like a web prompt or a woken run', async () => {
    const thread = streamingThread();
    const requestContext = new RequestContext();
    requestContext.set('controller', { threadId: 'thread-1', sessionId: 'session-1', resourceId: 'resource-1' });
    const buildRenderContextForThread = vi.fn(async (threadId: string) =>
      threadId === 'thread-1'
        ? { platform: 'slack', textDisplay: 'hidden', streaming: { enabled: true }, chatThread: { post: thread.post } }
        : null,
    );
    const options: ChannelReplyOptions = { link, resolveRender: rebuildFrom(buildRenderContextForThread) };
    const tool = createChannelReplyTool(requestContext, options)[REPLY_TOOL_NAME] as unknown as ReplyTool;

    await feed(requestContext, ['{"text": "Build', ' is green"}'], options);
    expect(thread.streamed.join('')).toBe('Build is green');

    await tool.execute({ text: 'Build is green' }, { agent: { toolCallId: 'call-1' } });
    expect(thread.post).toHaveBeenCalledTimes(1);
    expect(thread.whole).toEqual([]);
  });

  for (const [ending, chunks] of [
    ['the run is aborted', [chunk('abort', {})]],
    ['the run errors', [chunk('error', { error: new Error('boom') })]],
    ['the run ends', [chunk('finish', {})]],
  ] as const) {
    it(`ends a streamed post with what was shown when ${ending} before the tool runs`, async () => {
      const thread = streamingThread();
      const { requestContext } = channelRun({ post: thread.post });

      const run = await feed(requestContext, ['{"text": "Here is the full report: part one']);
      expect(thread.streamed.join('')).toBe('Here is the full report: part one');
      for (const part of chunks) await run(part);

      // The post settles instead of staying open in Slack, and nothing more is added to it.
      await thread.post.mock.results[0]!.value;
      expect(thread.streamed.join('')).toBe('Here is the full report: part one');
      expect(thread.deleted).toEqual([]);
    });
  }

  it('posts the reply whole when the streamed post fails', async () => {
    const thread = streamingThread({ fail: true });
    const { requestContext } = channelRun({ post: thread.post });
    const tool = await replyTool(requestContext);

    await feed(requestContext, ['{"text": "Hel', 'lo"}']);
    await tool.execute({ text: 'Hello' }, { agent: { toolCallId: 'call-1' } });

    expect(thread.whole).toEqual([{ markdown: 'Hello' }]);
  });

  it('posts the reply whole when the adapter does not stream', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ streaming: false, post: thread.post });
    const tool = await replyTool(requestContext);

    await feed(requestContext, ['{"text": "Hel', 'lo"}']);
    expect(thread.post).not.toHaveBeenCalled();
    await tool.execute({ text: 'Hello' }, { agent: { toolCallId: 'call-1' } });

    expect(thread.streamed).toEqual([]);
    expect(thread.whole).toEqual([{ markdown: 'Hello' }]);
  });

  it('deletes the streamed preview of a failed call and posts the answer instead', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ post: thread.post });
    const processor = new ChannelReplyStreamProcessor(stashed, () => true);
    const state: Record<string, unknown> = {};
    const run = (part: unknown) =>
      processor.processOutputStream({ part, state, requestContext, agent: channelAgent } as any);

    await run(chunk('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
    await run(chunk('tool-call-delta', { toolCallId: 'c1', argsTextDelta: '{"text":"Partial' }));
    await tick();
    await run(chunk('tool-error', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, error: 'bad input' }));
    await run(chunk('text-delta', { id: 't', text: 'Partial answer' }));
    await run(chunk('finish', { stepResult: { reason: 'stop' } }));
    await finishRun(processor, requestContext, [
      [called('c1', REPLY_TOOL_NAME, { text: 'Partial' }), threw('c1', REPLY_TOOL_NAME, 'bad input')],
      [said('Partial answer')],
    ]);

    expect(thread.deleted).toEqual(['Partial']);
    expect(thread.whole).toEqual([{ markdown: 'Partial answer' }]);
  });

  it('deletes its preview when another process ran the call and posted the reply whole', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ post: thread.post });
    const processor = new ChannelReplyStreamProcessor(stashed, () => true);
    const state: Record<string, unknown> = {};
    const run = (part: unknown) =>
      processor.processOutputStream({ part, state, requestContext, agent: channelAgent } as any);

    await run(chunk('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
    await run(chunk('tool-call-delta', { toolCallId: 'c1', argsTextDelta: '{"text":"On it' }));
    await tick();
    // The tool ran elsewhere, so this process's stream was never finished by it.
    await run(chunk('tool-result', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, result: { posted: true } }));
    await run(chunk('finish', { stepResult: { reason: 'stop' } }));

    expect(thread.deleted).toEqual(['On it']);
    expect(thread.whole).toEqual([]);
  });

  it('deletes its preview at the end of the run when the call ran on another process and its result never came back here', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ post: thread.post });
    const processor = new ChannelReplyStreamProcessor(stashed, () => true);
    const state: Record<string, unknown> = {};
    const run = (part: unknown) =>
      processor.processOutputStream({ part, state, requestContext, agent: channelAgent } as any);

    await run(chunk('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
    await run(chunk('tool-call-delta', { toolCallId: 'c1', argsTextDelta: '{"text":"On it' }));
    await tick();
    await run(chunk('tool-call', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, args: { text: 'On it' } }));
    // A durable tool step processes its result on the process that ran it, so no
    // tool-result reaches this one before the run finishes.
    await run(chunk('finish', { stepResult: { reason: 'stop' } }));

    expect(thread.deleted).toEqual(['On it']);
  });

  it('posts the reply whole on a process whose rebuilt request context carries the stream map as {}', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ post: thread.post });
    // A request context rebuilt from its JSON snapshot turns the stream Map into a plain object.
    requestContext.set('mastra__channelReplyStreams', {});
    const processor = new ChannelReplyStreamProcessor(stashed, () => true);
    const run = (part: unknown) =>
      processor.processOutputStream({ part, state: {}, requestContext, agent: channelAgent } as any);
    const tool = await replyTool(requestContext);

    await tool.execute({ text: 'Hello' }, { agent: { toolCallId: 'c1' } });
    await run(chunk('tool-result', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, result: { posted: true } }));
    await run(chunk('finish', { stepResult: { reason: 'stop' } }));

    expect(thread.whole).toEqual([{ markdown: 'Hello' }]);
    expect(thread.deleted).toEqual([]);
  });

  it('deletes its preview at the end of the step when the call ran on another process', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ post: thread.post });
    const processor = new ChannelReplyStreamProcessor(stashed, () => true);
    const state: Record<string, unknown> = {};
    const run = (part: unknown) =>
      processor.processOutputStream({ part, state, requestContext, agent: channelAgent } as any);

    await run(chunk('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
    await run(chunk('tool-call-delta', { toolCallId: 'c1', argsTextDelta: '{"text":"On it' }));
    await tick();
    await run(chunk('tool-call', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, args: { text: 'On it' } }));
    await run(chunk('step-finish', { stepResult: { reason: 'tool-calls' } }));

    expect(thread.deleted).toEqual(['On it']);
  });

  it.each(['abort', 'error', 'tripwire'])(
    'deletes the preview of a call that ran elsewhere when the run ends with %s, and keeps one the model never finished',
    async type => {
      const thread = streamingThread();
      const { requestContext } = channelRun({ post: thread.post });
      const processor = new ChannelReplyStreamProcessor(stashed, () => true);
      const state: Record<string, unknown> = {};
      const run = (part: unknown) =>
        processor.processOutputStream({ part, state, requestContext, agent: channelAgent } as any);

      await run(chunk('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
      await run(chunk('tool-call-delta', { toolCallId: 'c1', argsTextDelta: '{"text":"Ran' }));
      await run(chunk('tool-call', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, args: { text: 'Ran' } }));
      await run(chunk('tool-call-input-streaming-start', { toolCallId: 'c2', toolName: REPLY_TOOL_NAME }));
      await run(chunk('tool-call-delta', { toolCallId: 'c2', argsTextDelta: '{"text":"Cut' }));
      await tick();
      await run(chunk(type, {}));

      expect(thread.deleted).toEqual(['Ran']);
      expect(thread.streamed.join('')).toContain('Cut');
      expect(state.called).toEqual({});
    },
  );

  it('posts the answer when a streamed call is rejected before showing any text', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ post: thread.post });
    const processor = new ChannelReplyStreamProcessor(stashed, () => true);
    const state: Record<string, unknown> = {};
    const run = (part: unknown) =>
      processor.processOutputStream({ part, state, requestContext, agent: channelAgent } as any);

    await run(chunk('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
    await run(chunk('tool-call-delta', { toolCallId: 'c1', argsTextDelta: '{"text":"   "}' }));
    await tick();
    await run(chunk('tool-error', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, error: 'blank text' }));
    await run(chunk('text-delta', { id: 't', text: 'Done — all green.' }));
    await run(chunk('finish', { stepResult: { reason: 'stop' } }));
    await finishRun(processor, requestContext, [
      [called('c1', REPLY_TOOL_NAME, { text: '   ' }), threw('c1', REPLY_TOOL_NAME, 'blank text')],
      [said('Done — all green.')],
    ]);

    expect(thread.streamed).toEqual([]);
    expect(thread.whole).toEqual([{ markdown: 'Done — all green.' }]);
  });

  it('leaves runs whose thread shows reply text alone', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ textDisplay: 'show', post: thread.post });
    await feed(requestContext, ['{"text": "Hello"}']);
    expect(thread.post).not.toHaveBeenCalled();
  });

  // COR-1738: the model step and the tool step can run on different processes, so the tool can't
  // finish a post the model step opened. With the agent's own reply tool and a memory thread, the
  // model step finishes the post itself and records the call, and the tool step posts nothing.
  describe('finished by the model step', () => {
    async function modelStep({
      thread = streamingThread(),
      agentTool = true,
      memoryThread = true,
      newThread = false,
      messageList,
      replyLink = link,
      fga,
    }: {
      thread?: ReturnType<typeof streamingThread>;
      agentTool?: boolean;
      memoryThread?: boolean;
      newThread?: boolean;
      messageList?: MessageList;
      /** The adapter's session link, shared by the processor and the tool as hosts configure them. */
      replyLink?: ChannelReplyOptions['link'];
      /** Tool authorization on the Mastra server the run's agent belongs to. */
      fga?: IFGAProvider;
    } = {}) {
      const storage = new InMemoryStore();
      const agent = runAgent(fga);
      const memory = (await storage.getStore('memory'))!;
      await memory.saveThread({
        thread: { id: 'thread-1', resourceId: 'resource-1', title: 't', createdAt: new Date(), updatedAt: new Date() },
      });
      const { requestContext } = channelRun({ post: thread.post as never });
      if (memoryThread) requestContext.set('MastraMemory', { thread: { id: 'thread-1' }, resourceId: 'resource-1' });
      if (newThread) markNewChannelThread(requestContext);
      // Reply mode sets this on each step.
      requestContext.set(AGENT_REPLY_TOOL_KEY, agentTool);
      const processor = new ChannelReplyStreamProcessor(
        stashed,
        () => false,
        async () => memory,
        () => replyLink,
      );
      const state: Record<string, unknown> = {};
      const run = new AbortController();
      const send = (type: string, payload: Record<string, unknown>) =>
        processor.processOutputStream({
          part: { type, runId: 'run-1', from: 'AGENT', payload },
          state,
          requestContext,
          messageList,
          abortSignal: run.signal,
          agent,
        } as any);
      /** The model writes a whole `reply_in_thread` call. */
      const write = async (toolCallId: string, args: Record<string, unknown>) => {
        await send('tool-call-input-streaming-start', { toolCallId, toolName: REPLY_TOOL_NAME });
        await send('tool-call-delta', { toolCallId, argsTextDelta: JSON.stringify(args) });
        await tick();
        return send('tool-call', { toolCallId, toolName: REPLY_TOOL_NAME, args });
      };
      /** The call's tool step, on a process with its own request context, as a worker runs it. */
      const toolStep = async (toolCallId: string, input: { text: string; final?: boolean | null }) => {
        const elsewhere = channelRun({ post: thread.post as never });
        if (newThread) markNewChannelThread(elsewhere.requestContext);
        const tool = createChannelReplyTool(elsewhere.requestContext, { link: replyLink, resolveRender: stashed })[
          REPLY_TOOL_NAME
        ] as unknown as ReplyTool;
        return tool.execute(input as never, {
          mastra: { getStorage: () => storage, getLogger: () => undefined },
          agent: { toolCallId, runId: 'run-1', threadId: 'thread-1', resourceId: 'resource-1' },
        });
      };
      const claims = async () =>
        (await memory.getThreadById({ threadId: 'thread-1' }))?.metadata?.mastra__channelReplies;
      return { thread, memory, requestContext, state, send, write, toolStep, claims, abort: () => run.abort() };
    }

    it('finishes the post once the model has written the call, and the tool step posts nothing', async () => {
      const step = await modelStep();

      await step.write('c1', { text: 'On it, running the tests.' });
      expect(step.thread.streamed.join('')).toBe('On it, running the tests.');
      await expect(step.toolStep('c1', { text: 'On it, running the tests.' })).resolves.toEqual({ posted: true });

      expect(step.thread.post).toHaveBeenCalledTimes(1);
      expect(step.thread.deleted).toEqual([]);
    });

    it('finishes in place a reply whose arguments the tool repairs, like "final": null', async () => {
      const step = await modelStep();

      await step.write('c1', { text: 'Done.', final: null });
      await step.toolStep('c1', { text: 'Done.', final: null });

      expect(step.thread.post).toHaveBeenCalledTimes(1);
      expect(step.thread.deleted).toEqual([]);
      expect(await step.claims()).toEqual(['run-1:c1']);
    });

    it('deletes the preview of a call with arguments the tool rejects', async () => {
      const step = await modelStep();

      await step.write('c1', { text: 'Hi', threadId: 't' });

      expect(step.thread.deleted).toEqual(['Hi']);
      expect(await step.claims()).toBeUndefined();
    });

    it('deletes the preview of a call an earlier attempt already posted', async () => {
      const step = await modelStep();
      await step.toolStep('c1', { text: 'On it.' });

      // The model step runs again and writes the same call.
      await step.write('c1', { text: 'On it.' });

      expect(step.thread.whole).toEqual([{ markdown: 'On it.' }]);
      expect(step.thread.deleted).toEqual(['On it.']);
    });

    it('deletes the preview and leaves the reply to the tool when the call cannot be recorded', async () => {
      const step = await modelStep();
      vi.spyOn(step.memory, 'updateThreadMetadata').mockRejectedValueOnce(new Error('connection reset'));

      await step.write('c1', { text: 'On it.' });
      await step.toolStep('c1', { text: 'On it.' });

      expect(step.thread.deleted).toEqual(['On it.']);
      expect(step.thread.whole).toEqual([{ markdown: 'On it.' }]);
    });

    it('lets the tool post the reply whole when the streamed post fails', async () => {
      const step = await modelStep({ thread: streamingThread({ fail: true }) });

      await step.write('c1', { text: 'On it.' });
      expect(await step.claims()).toEqual([]);
      await step.toolStep('c1', { text: 'On it.' });

      expect(step.thread.whole).toEqual([{ markdown: 'On it.' }]);
      expect(await step.claims()).toEqual(['run-1:c1']);
    });

    it('stops waiting for the post when the run is cancelled, and keeps the call recorded', async () => {
      // Slack never answers.
      const thread = streamingThread();
      thread.post.mockImplementation(() => new Promise(() => {}));
      const step = await modelStep({ thread });

      const called = step.write('c1', { text: 'On it.' });
      await vi.waitFor(async () => expect(await step.claims()).toEqual(['run-1:c1']));
      step.abort();
      await called;
      await step.toolStep('c1', { text: 'On it.' });

      expect(thread.post).toHaveBeenCalledTimes(1);
    });

    it('stops waiting to delete a preview Slack holds open when the run is cancelled, and deletes it once Slack answers', async () => {
      const thread = streamingThread();
      const remove = vi.fn(async () => {});
      let answer!: () => void;
      const step = await modelStep({ thread });
      await step.toolStep('c1', { text: 'On it.' });
      thread.post.mockImplementationOnce(() => new Promise(resolve => (answer = () => resolve({ delete: remove }))));

      // The model step runs again and writes the call an earlier attempt already posted.
      const called = step.write('c1', { text: 'On it.' });
      await vi.waitFor(() => expect(answer).toBeDefined());
      step.abort();
      await called;
      expect(remove).not.toHaveBeenCalled();
      answer();

      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    });

    it('ends only the first reply of a new thread with the session link', async () => {
      const buildLink = vi.fn(() => SESSION_URL);
      const step = await modelStep({ newThread: true, replyLink: { label: 'Open session ↗', link: buildLink } });

      await step.write('c1', { text: 'On it.' });
      await step.write('c2', { text: 'Done.' });
      // Once the link is out, later replies of the run don't build it again.
      expect(buildLink).toHaveBeenCalledTimes(1);
      await step.toolStep('c2', { text: 'Done.' });

      expect(step.thread.post).toHaveBeenCalledTimes(2);
      expect(step.thread.streamed.join('')).toBe(`On it.\n\n[Open session ↗](${SESSION_URL})Done.`);
      expect((await step.memory.getThreadById({ threadId: 'thread-1' }))?.metadata?.mastra__channelThreadLinked).toBe(
        'run-1:c1',
      );
    });

    // A durable model step's request context doesn't carry the run's memory; its message list does.
    it('records the call under the thread of the message list when the request context has no memory', async () => {
      const step = await modelStep({
        memoryThread: false,
        messageList: new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' }),
      });

      await step.write('c1', { text: 'On it.' });
      await step.toolStep('c1', { text: 'On it.' });

      expect(await step.claims()).toEqual(['run-1:c1']);
      expect(step.thread.post).toHaveBeenCalledTimes(1);
      expect(step.thread.deleted).toEqual([]);
    });

    it('builds the session link from the thread of the message list when the request context has no memory', async () => {
      const buildLink = vi.fn(({ threadId, resourceId }) => `https://app.test/${resourceId}/${threadId}`);
      const step = await modelStep({
        memoryThread: false,
        newThread: true,
        messageList: new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' }),
        replyLink: { label: 'Open', link: buildLink },
      });

      await step.write('c1', { text: 'On it.' });

      expect(buildLink).toHaveBeenCalledWith(
        expect.objectContaining({ threadId: 'thread-1', resourceId: 'resource-1' }),
      );
      expect(step.thread.streamed.join('')).toBe('On it.\n\n[Open](https://app.test/resource-1/thread-1)');
    });

    it('deletes the preview and fails the step on a worker that no longer owns the run', async () => {
      const step = await modelStep();
      const conflict = new RunFenceConflictError(
        { runId: 'run-1', generation: 1, ownerId: 'worker-a' } as never,
        'updateThreadMetadata',
      );
      vi.spyOn(step.memory, 'updateThreadMetadata').mockRejectedValueOnce(conflict);

      await expect(step.write('c1', { text: 'On it.' })).rejects.toBe(conflict);

      expect(step.thread.deleted).toEqual(['On it.']);
    });

    // A provider that sends the arguments only with the call opens the post at the finish, after the claim.
    it('hands the reply back to the tool when finishing the post throws after the call was recorded', async () => {
      const step = await modelStep();
      step.thread.post.mockImplementationOnce(() => {
        throw new Error('socket closed');
      });

      await step.send('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME });
      await step.send('tool-call', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, args: { text: 'On it.' } });
      expect(await step.claims()).toEqual([]);
      await step.toolStep('c1', { text: 'On it.' });

      expect(step.thread.whole).toEqual([{ markdown: 'On it.' }]);
      expect(step.thread.streamed).toEqual([]);
    });

    // Hosts give the processor and the tool the same link, so both fail the same way.
    it('deletes the preview, and the tool fails the call, when the session link cannot be built', async () => {
      const broken = {
        link: () => {
          throw new Error('link failed');
        },
      };
      const step = await modelStep({ newThread: true, replyLink: broken });

      await step.write('c1', { text: 'On it.' });
      await expect(step.toolStep('c1', { text: 'On it.' })).rejects.toThrow('link failed');

      expect(step.thread.deleted).toEqual(['On it.']);
      expect(step.thread.whole).toEqual([]);
      expect(await step.claims()).toEqual([]);
    });

    it('deletes the preview of a call whose result arrives without the call itself', async () => {
      const step = await modelStep();

      await step.send('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME });
      await step.send('tool-call-delta', { toolCallId: 'c1', argsTextDelta: '{"text":"On it' });
      await tick();
      await step.send('tool-error', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, error: 'not found' });

      expect(step.thread.deleted).toEqual(['On it']);
      expect(step.state.finishing).toEqual({});
    });

    // The tool step authorizes the call (tools:execute) before it posts, and a reply finished here could
    // not be taken back when that check denies it.
    it('shows nothing until the tool posts the reply whole when tool authorization (FGA) is configured', async () => {
      const step = await modelStep({ fga: { require: async () => {} } as unknown as IFGAProvider });

      await step.write('c1', { text: 'On it.' });
      expect(step.thread.post).not.toHaveBeenCalled();
      expect(await step.claims()).toBeUndefined();
      await (await replyTool(step.requestContext)).execute({ text: 'On it.' }, { agent: { toolCallId: 'c1' } });

      expect(step.thread.whole).toEqual([{ markdown: 'On it.' }]);
      expect(step.thread.streamed).toEqual([]);
    });

    // Without the run's Mastra there is no telling whether the tool step authorizes the call first.
    it('shows nothing until the tool posts the reply whole when the run has no Mastra to ask', async () => {
      const thread = streamingThread();
      const { requestContext } = channelRun({ post: thread.post });
      const processor = new ChannelReplyStreamProcessor(stashed);
      const run = (part: unknown) => processor.processOutputStream({ part, state: {}, requestContext } as any);

      await run(chunk('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
      await run(chunk('tool-call-delta', { toolCallId: 'c1', argsTextDelta: '{"text":"On it."}' }));
      await (await replyTool(requestContext)).execute({ text: 'On it.' }, { agent: { toolCallId: 'c1' } });

      expect(thread.whole).toEqual([{ markdown: 'On it.' }]);
      expect(thread.streamed).toEqual([]);
    });

    // Only a reply tool that skips approval is finished before the tool step: the one from
    // createChannelReplyTool built with `streaming: true`. Any other posts in its own tool step, after approval.
    it.each([
      ['the reply tool from createChannelReplyTool built for streaming', 'streaming', true],
      ['the reply tool from createChannelReplyTool built without streaming', 'static', false],
      ['a reply_in_thread tool the agent built itself', 'own', false],
    ] as const)('finishes the post in the model step only for %s', async (_name, built, fromChannels) => {
      const step = await modelStep();
      const own =
        built !== 'own'
          ? createChannelReplyTool(step.requestContext, { resolveRender: stashed, streaming: built === 'streaming' })[
              REPLY_TOOL_NAME
            ]
          : createTool({
              id: REPLY_TOOL_NAME,
              description: 'Post in the thread',
              inputSchema: z.object({ text: z.string() }),
              execute: async () => ({ posted: true }),
            });
      await new ChannelReplyModeProcessor({
        resolveRender: async requestContext => stashed(requestContext!),
        adapter: () => ({ replyMode: 'tool' }),
      }).processInputStep({
        messageList: new MessageList({}),
        requestContext: step.requestContext,
        tools: { [REPLY_TOOL_NAME]: own },
        state: {},
      } as unknown as ProcessInputStepArgs);

      await step.write('c1', { text: 'On it.' });

      expect(step.requestContext.get(AGENT_REPLY_TOOL_KEY)).toBe(fromChannels);
      expect(await step.claims()).toEqual(fromChannels ? ['run-1:c1'] : undefined);
      if (!fromChannels) {
        // Left on the request context for the tool, which finishes it in place.
        await (await replyTool(step.requestContext)).execute({ text: 'On it.' }, { agent: { toolCallId: 'c1' } });
      }
      expect(step.thread.post).toHaveBeenCalledTimes(1);
      expect(step.thread.streamed.join('')).toBe('On it.');
      expect(step.thread.deleted).toEqual([]);
    });

    // Reply mode's own copy of the tool exists only on the process that ran the model step, and a
    // run without a memory thread has nowhere to record the call: the tool finishes the post.
    it.each([
      ["reply mode's own copy of the tool", { agentTool: false }],
      ['a run without a memory thread', { memoryThread: false }],
    ])('leaves the post to the tool for %s', async (_name, options) => {
      const step = await modelStep(options);

      await step.write('c1', { text: 'On it.' });
      expect(await step.claims()).toBeUndefined();
      await (await replyTool(step.requestContext)).execute({ text: 'On it.' }, { agent: { toolCallId: 'c1' } });

      expect(step.thread.post).toHaveBeenCalledTimes(1);
      expect(step.thread.streamed.join('')).toBe('On it.');
      expect(step.thread.deleted).toEqual([]);
    });
  });
});

describe('a run that answers without reply_in_thread', () => {
  const cameInOnChannel = (requestContext: RequestContext) => !!requestContext.get('channel');
  const processor = new ChannelReplyStreamProcessor(stashed, cameInOnChannel);

  it('posts the text written after its last tool call', async () => {
    const { requestContext, post } = channelRun({ streaming: false });

    await finishRun(processor, requestContext, [
      [said('Checking Pablo’s lane.'), called('c1', 'read_agent_thread')],
      [said('Yes — Pablo acked '), said('all three tasks.')],
    ]);

    expect(post).toHaveBeenCalledWith({ markdown: 'Yes — Pablo acked all three tasks.' });
  });

  it('posts no repeat of an answer the run already replied with', async () => {
    const { requestContext, post } = channelRun({ streaming: false });

    await finishRun(processor, requestContext, [
      [
        called('c1', REPLY_TOOL_NAME, { text: 'Pablo acked all three tasks.' }),
        returned('c1', REPLY_TOOL_NAME, { posted: true }),
      ],
      [said(' Pablo acked all three tasks. ')],
    ]);

    expect(post).not.toHaveBeenCalled();
  });

  // A final reply ends the run in its step; a run that gets here only posted notes.
  it('posts the text written after a reply that was not final', async () => {
    const { requestContext, post } = channelRun({ streaming: false });

    await finishRun(processor, requestContext, [
      [
        called('c1', REPLY_TOOL_NAME, { text: 'Posting a short explanation of how a jet engine works.' }),
        returned('c1', REPLY_TOOL_NAME, { posted: true }),
      ],
      [said('A jet engine pulls air in, squeezes it, burns fuel in it and pushes the hot gas out.')],
    ]);

    expect(post).toHaveBeenCalledWith({
      markdown: 'A jet engine pulls air in, squeezes it, burns fuel in it and pushes the hot gas out.',
    });
  });

  it('posts nothing for an empty or placeholder answer', async () => {
    const { requestContext, post } = channelRun({ streaming: false });

    await finishRun(processor, requestContext, [[said('  <empty_message>  ')]]);
    await finishRun(processor, requestContext, [[said('   ')]]);

    expect(post).not.toHaveBeenCalled();
  });

  // The durable engines end a cancelled run with `abort`, the plain agent with `aborted`.
  it.each(['error', 'abort', 'aborted', 'tripwire', 'suspended'])(
    'posts nothing for a run that ends with %s',
    async reason => {
      const { requestContext, post } = channelRun({ streaming: false });

      await finishRun(processor, requestContext, [[said('Working on it')]], reason);

      expect(post).not.toHaveBeenCalled();
    },
  );

  it('posts nothing for a run whose last step called a tool', async () => {
    const { requestContext, post } = channelRun({ streaming: false });

    await finishRun(processor, requestContext, [[said('Need approval'), called('c1', 'deploy')]], 'tool-calls');

    expect(post).not.toHaveBeenCalled();
  });

  it('posts the answer when a reply_in_thread call failed validation and posted nothing', async () => {
    const { requestContext, post } = channelRun({ streaming: false });

    // The tool refuses bad input with an error result rather than a thrown error.
    await finishRun(processor, requestContext, [
      [
        called('c1', REPLY_TOOL_NAME, { text: '' }),
        returned('c1', REPLY_TOOL_NAME, { error: true, message: 'text must not be blank' }),
      ],
      [said('Done — all green.')],
    ]);

    expect(post).toHaveBeenCalledWith({ markdown: 'Done — all green.' });
  });

  it('posts no repeat of an answer posted into the thread with postMessage', async () => {
    const { requestContext, post } = channelRun({ streaming: false });

    await finishRun(processor, requestContext, [
      [
        called('c1', 'postMessage', { threadId: 'slack:C1:1', message: 'Pablo acked all three tasks.' }),
        returned('c1', 'postMessage', { messageId: 'm1', threadId: 'slack:C1:1' }),
      ],
      [said('Pablo acked all three tasks.')],
    ]);

    expect(post).not.toHaveBeenCalled();
  });

  it('posts no repeat of an answer postMessage sent as markdown', async () => {
    const { requestContext, post } = channelRun({ streaming: false });

    await finishRun(processor, requestContext, [
      [
        called('c1', 'postMessage', {
          threadId: 'slack:C1:1',
          message: { markdown: 'Pablo acked all three tasks.\n' },
        }),
        returned('c1', 'postMessage', { messageId: 'm1', threadId: 'slack:C1:1' }),
      ],
      [said('Pablo acked all three tasks.')],
    ]);

    expect(post).not.toHaveBeenCalled();
  });

  it('posts the answer after a progress note sent into the thread with postMessage', async () => {
    const { requestContext, post } = channelRun({ streaming: false });

    await finishRun(processor, requestContext, [
      [
        called('c1', 'postMessage', { threadId: 'slack:C1:1', message: 'On it.' }),
        returned('c1', 'postMessage', { messageId: 'm1', threadId: 'slack:C1:1' }),
      ],
      [said('Pablo acked all three tasks.')],
    ]);

    expect(post).toHaveBeenCalledWith({ markdown: 'Pablo acked all three tasks.' });
  });

  it('posts the answer when postMessage put it in another thread', async () => {
    const { requestContext, post } = channelRun({ streaming: false });

    await finishRun(processor, requestContext, [
      [
        called('c1', 'postMessage', { threadId: 'slack:C1:2', message: 'Pablo acked all three tasks.' }),
        returned('c1', 'postMessage', { messageId: 'm1', threadId: 'slack:C1:2' }),
      ],
      [said('Pablo acked all three tasks.')],
    ]);

    expect(post).toHaveBeenCalledWith({ markdown: 'Pablo acked all three tasks.' });
  });

  it('posts nothing for a linked run that did not come in on the channel', async () => {
    const { requestContext, post } = channelRun({ streaming: false });
    requestContext.delete('channel');

    await finishRun(processor, requestContext, [[said('Answering the Studio user.')]]);

    expect(post).not.toHaveBeenCalled();
  });

  it('logs and keeps going when the fallback post fails', async () => {
    const post = vi.fn().mockRejectedValue(new Error('slack down'));
    const { requestContext } = channelRun({ streaming: false, post });
    const warn = vi.fn();
    (requestContext.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY) as any).logger = { warn };

    await expect(finishRun(processor, requestContext, [[said('Answer')]])).resolves.toBeDefined();

    expect(warn).toHaveBeenCalledWith('[channels] could not post the unsent answer', expect.anything());
  });

  it('leaves runs whose thread shows reply text alone', async () => {
    const { requestContext, post } = channelRun({ textDisplay: 'show', streaming: false });

    await finishRun(processor, requestContext, [[said('Hello')]]);

    expect(post).not.toHaveBeenCalled();
  });
});
