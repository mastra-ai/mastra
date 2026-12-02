import { describe, expect, it, vi } from 'vitest';
import { RequestContext } from '../request-context';
import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from './output-processor';

import { ChannelReplyStreamProcessor, createChannelReplyTool, partialStringField, REPLY_TOOL_NAME } from './reply-tool';
import type { ChannelReplyOptions } from './reply-tool';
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
  execute: (input: { text: string }, ctx: Record<string, unknown>) => Promise<unknown>;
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
    chatThread: { post },
  });
  requestContext.set('controller', {
    threadId: 'thread-1',
    sessionId: 'session-1',
    resourceId: 'resource-1',
    getState: () => ({ factoryProjectId: 'factory-1' }),
  });
  return { requestContext, post };
}

async function replyTool(requestContext: RequestContext): Promise<ReplyTool> {
  const tool = createChannelReplyTool(requestContext, { link, resolveRender: stashed })[REPLY_TOOL_NAME];
  expect(tool).toBeDefined();
  return tool as unknown as ReplyTool;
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
    const run = (part: unknown) => processor.processOutputStream({ part, state, requestContext } as any);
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

  it('keeps working after the run moves to another process, which rebuilds its context and state from JSON', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ post: thread.post });
    const processor = new ChannelReplyStreamProcessor(stashed, () => true);
    const state: Record<string, unknown> = {};
    const run = (part: unknown, rc: RequestContext, s: Record<string, unknown>) =>
      processor.processOutputStream({ part, state: s, requestContext: rc } as any);
    await run(
      chunk('tool-call-input-streaming-start', { toolCallId: 'call-1', toolName: REPLY_TOOL_NAME }),
      requestContext,
      state,
    );
    await run(
      chunk('tool-call-delta', { toolCallId: 'call-1', argsTextDelta: '{"text": "Hi"}' }),
      requestContext,
      state,
    );
    await tick();

    // The next step lands on a worker: everything it carries was serialized.
    const hopped = new RequestContext(Object.entries(JSON.parse(JSON.stringify(requestContext.toJSON()))));
    for (const [key, value] of requestContext.entries()) {
      if (key === CHAT_CHANNEL_RENDER_CONTEXT_KEY) hopped.set(key, value);
    }
    const hoppedState = JSON.parse(JSON.stringify(state));
    const tool = createChannelReplyTool(hopped, { link, resolveRender: stashed })[
      REPLY_TOOL_NAME
    ] as unknown as ReplyTool;

    await expect(tool.execute({ text: 'Hi' }, { agent: { toolCallId: 'call-1' } })).resolves.toEqual({ posted: true });
    await expect(
      run(chunk('tool-result', { toolCallId: 'call-1', toolName: REPLY_TOOL_NAME }), hopped, hoppedState),
    ).resolves.toBeDefined();
    await expect(run(chunk('finish', {}), hopped, hoppedState)).resolves.toBeDefined();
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
    const run = (part: unknown) => processor.processOutputStream({ part, state, requestContext } as any);

    await run(chunk('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
    await run(chunk('tool-call-delta', { toolCallId: 'c1', argsTextDelta: '{"text":"Partial' }));
    await tick();
    await run(chunk('tool-error', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, error: 'bad input' }));
    await run(chunk('text-delta', { id: 't', text: 'Partial answer' }));
    await run(chunk('finish', { stepResult: { reason: 'stop' } }));

    expect(thread.deleted).toEqual(['Partial']);
    expect(thread.whole).toEqual([{ markdown: 'Partial answer' }]);
  });

  it('deletes its preview when another process ran the call and posted the reply whole', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ post: thread.post });
    const processor = new ChannelReplyStreamProcessor(stashed, () => true);
    const state: Record<string, unknown> = {};
    const run = (part: unknown) => processor.processOutputStream({ part, state, requestContext } as any);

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
    const run = (part: unknown) => processor.processOutputStream({ part, state, requestContext } as any);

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
    const run = (part: unknown) => processor.processOutputStream({ part, state: {}, requestContext } as any);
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
    const run = (part: unknown) => processor.processOutputStream({ part, state, requestContext } as any);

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
      const run = (part: unknown) => processor.processOutputStream({ part, state, requestContext } as any);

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
    const run = (part: unknown) => processor.processOutputStream({ part, state, requestContext } as any);

    await run(chunk('tool-call-input-streaming-start', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
    await run(chunk('tool-call-delta', { toolCallId: 'c1', argsTextDelta: '{"text":"   "}' }));
    await tick();
    await run(chunk('tool-error', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, error: 'blank text' }));
    await run(chunk('text-delta', { id: 't', text: 'Done — all green.' }));
    await run(chunk('finish', { stepResult: { reason: 'stop' } }));

    expect(thread.streamed).toEqual([]);
    expect(thread.whole).toEqual([{ markdown: 'Done — all green.' }]);
  });

  it('leaves runs whose thread shows reply text alone', async () => {
    const thread = streamingThread();
    const { requestContext } = channelRun({ textDisplay: 'show', post: thread.post });
    await feed(requestContext, ['{"text": "Hello"}']);
    expect(thread.post).not.toHaveBeenCalled();
  });
});

describe('a run that answers without reply_in_thread', () => {
  const chunk = (type: string, payload: Record<string, unknown> = {}) =>
    ({ type, runId: 'r', from: 'AGENT', payload }) as any;
  const finish = chunk('finish', { stepResult: { reason: 'stop' } });

  const cameInOnChannel = (requestContext: RequestContext) => !!requestContext.get('channel');

  function runner(requestContext: RequestContext) {
    const processor = new ChannelReplyStreamProcessor(stashed, cameInOnChannel);
    const state: Record<string, unknown> = {};
    return (part: unknown) => processor.processOutputStream({ part, state, requestContext } as any);
  }

  it('posts the text written after its last tool call', async () => {
    const { requestContext, post } = channelRun({ streaming: false });
    const run = runner(requestContext);

    await run(chunk('text-delta', { id: 't', text: 'Checking Pablo’s lane.' }));
    await run(chunk('tool-call', { toolCallId: 'c1', toolName: 'read_agent_thread' }));
    await run(chunk('text-delta', { id: 't', text: 'Yes — Pablo acked ' }));
    await run(chunk('text-delta', { id: 't', text: 'all three tasks.' }));
    await run(finish);

    expect(post).toHaveBeenCalledWith({ markdown: 'Yes — Pablo acked all three tasks.' });
  });

  it('posts nothing when the run already replied', async () => {
    const { requestContext, post } = channelRun({ streaming: false });
    const run = runner(requestContext);

    await run(chunk('tool-call', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
    await run(chunk('tool-result', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, result: { posted: true } }));
    await run(chunk('text-delta', { id: 't', text: 'Relayed.' }));
    await run(finish);

    expect(post).not.toHaveBeenCalled();
  });

  it('posts nothing for an empty or placeholder answer', async () => {
    const { requestContext, post } = channelRun({ streaming: false });
    const run = runner(requestContext);

    await run(chunk('text-delta', { id: 't', text: '  <empty_message>  ' }));
    await run(finish);
    await run(chunk('text-delta', { id: 't', text: '   ' }));
    await run(finish);

    expect(post).not.toHaveBeenCalled();
  });

  it('posts nothing for a run that stops on a tool, errors or suspends', async () => {
    const { requestContext, post } = channelRun({ streaming: false });
    const run = runner(requestContext);

    await run(chunk('text-delta', { id: 't', text: 'Working on it' }));
    await run(chunk('error', { error: 'boom' }));
    await run(chunk('text-delta', { id: 't', text: 'Need approval' }));
    await run(chunk('tool-call-approval', { toolCallId: 'c2', toolName: 'deploy' }));
    await run(finish);

    expect(post).not.toHaveBeenCalled();
  });

  it('posts the answer when a reply_in_thread call failed validation and posted nothing', async () => {
    const { requestContext, post } = channelRun({ streaming: false });
    const run = runner(requestContext);

    await run(chunk('tool-call', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME }));
    await run(chunk('tool-error', { toolCallId: 'c1', toolName: REPLY_TOOL_NAME, error: 'text must not be blank' }));
    await run(chunk('text-delta', { id: 't', text: 'Done — all green.' }));
    await run(finish);

    expect(post).toHaveBeenCalledWith({ markdown: 'Done — all green.' });
  });

  it('posts nothing for a linked run that did not come in on the channel', async () => {
    const { requestContext, post } = channelRun({ streaming: false });
    requestContext.delete('channel');
    const run = runner(requestContext);

    await run(chunk('text-delta', { id: 't', text: 'Answering the Studio user.' }));
    await run(finish);

    expect(post).not.toHaveBeenCalled();
  });

  it('logs and keeps going when the fallback post fails', async () => {
    const post = vi.fn().mockRejectedValue(new Error('slack down'));
    const { requestContext } = channelRun({ streaming: false, post });
    const warn = vi.fn();
    (requestContext.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY) as any).logger = { warn };
    const run = runner(requestContext);

    await run(chunk('text-delta', { id: 't', text: 'Answer' }));
    await expect(run(finish)).resolves.toBeDefined();

    expect(warn).toHaveBeenCalledWith('[channels] could not post the unsent answer', expect.anything());
  });

  it('leaves runs whose thread shows reply text alone', async () => {
    const { requestContext, post } = channelRun({ textDisplay: 'show', streaming: false });
    const run = runner(requestContext);

    await run(chunk('text-delta', { id: 't', text: 'Hello' }));
    await run(finish);

    expect(post).not.toHaveBeenCalled();
  });
});
