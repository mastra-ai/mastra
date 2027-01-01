import { describe, expect, it, vi } from 'vitest';

import { MessageList } from '../agent/message-list';
import { RequestContext } from '../request-context';
import { InMemoryStore } from '../storage';
import type { ChatChannelRenderContext } from './output-processor';
import { channelThreadLinkClaimed, createChannelReplyTool, REPLY_TOOL_NAME } from './reply-tool';
import { ChannelThreadLinkButtonProcessor } from './thread-link-button-processor';
import { markNewChannelThread } from './thread-link-processor';

const URL = 'https://app.test/threads/t1';

async function setup({
  isNew = true,
  placement = 'start' as 'start' | 'reply',
  typingStatus = undefined as false | undefined,
  metadata = {} as Record<string, unknown>,
} = {}) {
  const storage = new InMemoryStore();
  const memory = (await storage.getStore('memory'))!;
  const now = new Date();
  await memory.saveThread({ thread: { id: 't1', resourceId: 'r1', metadata, createdAt: now, updatedAt: now } });
  const calls: string[] = [];
  const post = vi.fn(async (_message: unknown) => void calls.push('post'));
  const startTyping = vi.fn(async (status?: string) => void calls.push(`status: ${status}`));
  const warn = vi.fn();
  const render = {
    platform: 'slack',
    textDisplay: 'hidden',
    chatThread: { post, startTyping },
    logger: { warn, debug: vi.fn() },
  } as unknown as ChatChannelRenderContext;
  const link = {
    label: 'Open session →',
    placement,
    link: ({ threadId = '' }) => `https://app.test/threads/${threadId}`,
  };
  const context = () => {
    const requestContext = new RequestContext();
    requestContext.set('MastraMemory', { thread: { id: 't1' }, resourceId: 'r1' });
    if (isNew) markNewChannelThread(requestContext);
    return requestContext;
  };
  const processor = new ChannelThreadLinkButtonProcessor({
    resolveRender: async () => render,
    adapter: () => ({ threadLink: link, typingStatus }),
    memoryStore: async () => memory,
  });
  const durableState: Record<string, unknown> = {};
  const step = (stepNumber: number, runId = 'run-1') =>
    processor.processInputStep({
      stepNumber,
      runId,
      requestContext: context(),
      messageList: new MessageList({ threadId: 't1', resourceId: 'r1' }),
      durableState,
    } as any);
  // Its own request context, as on another process.
  const reply = (text: string, toolCallId = 'call-1') =>
    createChannelReplyTool(context(), { resolveRender: async () => render, link })[REPLY_TOOL_NAME]!.execute!(
      { text },
      {
        mastra: { getStorage: () => storage, getLogger: () => undefined },
        agent: { toolCallId, threadId: 't1', resourceId: 'r1', runId: 'run-1' },
      } as any,
    );
  const claimed = async () => channelThreadLinkClaimed((await memory.getThreadById({ threadId: 't1' }))?.metadata);
  return { step, reply, post, startTyping, warn, calls, claimed, durableState };
}

const button = expect.objectContaining({
  type: 'card',
  children: [expect.objectContaining({ children: [expect.objectContaining({ url: URL, label: 'Open session →' })] })],
});

describe('ChannelThreadLinkButtonProcessor', () => {
  it('posts the button once, sets the status Slack cleared, and leaves the reply without a link', async () => {
    const { step, reply, post, calls } = await setup();
    await step(0);
    await step(1);
    await reply('Done');
    expect(post.mock.calls).toEqual([[button], [{ markdown: 'Done' }]]);
    expect(calls).toEqual(['post', 'status: is thinking...', 'post']);
  });

  it('puts the link on the first reply when the button cannot post, and does not try again', async () => {
    const { step, reply, post, warn, claimed, durableState } = await setup();
    post.mockRejectedValueOnce(new Error('Slack is down'));
    await step(0);
    expect(await claimed()).toBe(false);
    await reply('Looking');
    await step(1);
    await reply('Done', 'call-2');
    expect(post.mock.calls.slice(1)).toEqual([
      [{ markdown: `Looking\n\n[Open session →](${URL})` }],
      [{ markdown: 'Done' }],
    ]);
    expect(durableState.linked).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });

  it('posts one button when two runs open the same thread', async () => {
    const { step, post } = await setup();
    await Promise.all([step(0, 'run-1'), step(0, 'run-2')]);
    expect(post).toHaveBeenCalledOnce();
  });

  it.each([
    ['on a reused thread', { isNew: false }],
    ['with the default placement', { placement: 'reply' as const }],
    ['when the thread already has its link', { metadata: { mastra__channelThreadLinked: 'run-0:call-0' } }],
  ])('posts nothing %s', async (_name, options) => {
    const { step, post, startTyping } = await setup(options);
    await step(0);
    expect(post).not.toHaveBeenCalled();
    expect(startTyping).not.toHaveBeenCalled();
  });

  it('sets no status when the adapter turned statuses off', async () => {
    const { step, post, startTyping } = await setup({ typingStatus: false });
    await step(0);
    expect(post).toHaveBeenCalledOnce();
    expect(startTyping).not.toHaveBeenCalled();
  });
});
