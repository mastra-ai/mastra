import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent';
import { MessageList } from '../agent/message-list';
import type { MastraDBMessage } from '../agent/message-list';
import { Mastra } from '../mastra';
import type { ProcessInputStepArgs } from '../processors';
import { RequestContext } from '../request-context';
import { InMemoryStore } from '../storage';
import type { MemoryStorage } from '../storage/domains/memory/base';
import { RunFenceConflictError } from '../storage/run-fencing';

import { AgentChannels } from './agent-channels';
import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from './output-processor';
import { ChannelReplyReminderProcessor } from './reply-reminder-processor';
import { createChannelReplyTool, REPLY_TOOL_NAME } from './reply-tool';

const MINUTE = 60_000;

/** A finished `reply_in_thread` call or other tool call, as the response bucket holds it. */
function toolMessage(
  id: string,
  toolName: string,
  state: 'call' | 'result' = 'result',
  createdAt = new Date(),
): MastraDBMessage {
  return {
    id: `assistant-${id}`,
    role: 'assistant',
    createdAt,
    threadId: 'thread-1',
    resourceId: 'resource-1',
    content: {
      format: 2,
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: {
            state,
            toolCallId: id,
            toolName,
            args: {},
            ...(state === 'result' ? { result: { posted: true } } : {}),
          },
        } as MastraDBMessage['content']['parts'][number],
      ],
    },
  };
}

function run({ tools = { [REPLY_TOOL_NAME]: {} } as Record<string, unknown> } = {}) {
  let now = 0;
  const processor = new ChannelReplyReminderProcessor({ afterMs: 5 * MINUTE, now: () => now });
  const messageList = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
  const state: Record<string, unknown> = {};
  const signals: Array<{ type: string; contents: unknown }> = [];
  const sendSignal = async (signal: { type: string; contents: unknown }) => {
    signals.push(signal);
    return signal as never;
  };
  let calls = 0;
  return {
    messageList,
    signals,
    advance(ms: number) {
      now += ms;
    },
    /** Runs one step and returns the nudge it sent, if any. */
    async step(): Promise<string | undefined> {
      const before = signals.length;
      await processor.processInputStep({ messageList, tools, state, sendSignal } as unknown as ProcessInputStepArgs);
      return signals.length > before ? String(signals.at(-1)!.contents) : undefined;
    },
    callTool(toolName: string, state: 'call' | 'result' = 'result') {
      calls += 1;
      messageList.add(toolMessage(`call-${calls}`, toolName, state, new Date(now)), 'response');
    },
  };
}

/** A memory thread in a store every worker shares, as Postgres or LibSQL is. */
async function sharedThread() {
  const storage = new InMemoryStore();
  const memory = (await storage.getStore('memory'))!;
  await memory.saveThread({
    thread: { id: 'thread-1', resourceId: 'resource-1', title: 't', createdAt: new Date(), updatedAt: new Date() },
  });
  return { storage, memory };
}

/** One worker's reminder for a run, with its own processor state, as each process keeps. */
function worker(
  memory: MemoryStorage,
  {
    runId = 'run-1',
    send = async () => {},
  }: { runId?: string; send?: (signal: { type: string; contents: unknown }) => Promise<void> } = {},
) {
  const processor = new ChannelReplyReminderProcessor({ afterMs: 5 * MINUTE, memoryStore: async () => memory });
  const messageList = new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' });
  const state: Record<string, unknown> = {};
  const signals: string[] = [];
  const sendSignal = async (signal: { type: string; contents: unknown }) => {
    await send(signal);
    signals.push(String(signal.contents));
    return signal as never;
  };
  return {
    messageList,
    signals,
    /** Runs one model step and returns the nudge it sent, if any. */
    async step(): Promise<string | undefined> {
      const before = signals.length;
      await processor.processInputStep({
        messageList,
        tools: { [REPLY_TOOL_NAME]: {} },
        state,
        sendSignal,
        runId,
      } as unknown as ProcessInputStepArgs);
      return signals.length > before ? signals.at(-1) : undefined;
    },
  };
}

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe('ChannelReplyReminderProcessor', () => {
  it('stays out of runs without the reply tool', async () => {
    const r = run({ tools: {} });
    await r.step();
    r.advance(60 * MINUTE);
    expect(await r.step()).toBeUndefined();
  });

  it('nudges a run that has worked five minutes without posting, as a reactive signal', async () => {
    const r = run();
    expect(await r.step()).toBeUndefined();
    r.advance(4 * MINUTE);
    r.callTool('execute_command');
    expect(await r.step()).toBeUndefined();

    r.advance(2 * MINUTE);
    expect(await r.step()).toBe(
      'It has been 6 minutes since you last posted in this thread. If the people there would want to know where things stand, post a short status with `reply_in_thread`. Otherwise keep working.',
    );
    expect(r.signals.at(-1)!.type).toBe('reactive');
  });

  it('leaves the system prompt alone, so the cached prompt prefix holds', async () => {
    const r = run();
    await r.step();
    r.advance(6 * MINUTE);
    expect(await r.step()).toBeDefined();
    expect(r.messageList.getAllSystemMessages()).toHaveLength(0);
  });

  it('nudges once, then waits another five minutes before nudging again', async () => {
    const r = run();
    await r.step();
    r.advance(6 * MINUTE);
    expect(await r.step()).toBeDefined();
    r.advance(MINUTE);
    expect(await r.step()).toBeUndefined();
    r.advance(4 * MINUTE);
    expect(await r.step()).toContain('It has been 5 minutes');
    expect(r.signals).toHaveLength(2);
  });

  it('starts the clock again once the agent posts', async () => {
    const r = run();
    await r.step();
    r.advance(4 * MINUTE);
    r.callTool(REPLY_TOOL_NAME);
    expect(await r.step()).toBeUndefined();
    r.advance(4 * MINUTE);
    expect(await r.step()).toBeUndefined();
    r.advance(MINUTE);
    expect(await r.step()).toContain('It has been 5 minutes');
  });

  it('does not count a reply call that has not finished', async () => {
    const r = run();
    await r.step();
    r.advance(6 * MINUTE);
    r.callTool(REPLY_TOOL_NAME, 'call');
    expect(await r.step()).toBeDefined();
  });
});

// COR-1739: each worker kept its own clock in processor state, so a run on three
// workers was nudged three times, and a reply posted on one worker reset only its clock.
describe('ChannelReplyReminderProcessor on a run that several workers step', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Posts through the real reply tool, on whichever worker runs the tool step. */
  async function postReply(storage: InMemoryStore, toolCallId: string) {
    const requestContext = new RequestContext();
    const render = { platform: 'slack', textDisplay: 'hidden', chatThread: { post: async () => ({}) } };
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, render);
    const tool = createChannelReplyTool(requestContext, { resolveRender: async () => render as never })[
      REPLY_TOOL_NAME
    ] as unknown as { execute: (input: { text: string }, context: unknown) => Promise<unknown> };
    await tool.execute(
      { text: 'Still on it.' },
      {
        mastra: { getStorage: () => storage, getLogger: () => undefined },
        agent: { toolCallId, runId: 'run-1', threadId: 'thread-1', resourceId: 'resource-1' },
      },
    );
  }

  it('nudges the run once, not once per worker, and again five minutes later', async () => {
    const { memory } = await sharedThread();
    const getThreadById = vi.spyOn(memory, 'getThreadById');
    const updateThreadMetadata = vi.spyOn(memory, 'updateThreadMetadata');
    // The in-memory store's metadata update reads the thread itself; count the reminder's own reads.
    const reads = () => getThreadById.mock.calls.length - updateThreadMetadata.mock.calls.length;
    const storageCalls = () => getThreadById.mock.calls.length + updateThreadMetadata.mock.calls.length;
    const a = worker(memory);
    const b = worker(memory);
    await a.step();
    await b.step();
    expect(reads()).toBe(2);
    const afterFirstSteps = storageCalls();

    const nudgedAt: number[] = [];
    for (let minute = 1; minute <= 10; minute++) {
      advance(MINUTE);
      if (await (minute % 2 ? b : a).step()) nudgedAt.push(minute);
      // Until minute 5 each worker's cached clock is younger than five minutes.
      if (minute === 4) expect(storageCalls()).toBe(afterFirstSteps);
    }

    expect(nudgedAt).toEqual([5, 10]);
    expect([...a.signals, ...b.signals]).toEqual(Array(2).fill(expect.stringContaining('It has been 5 minutes')));
  });

  it('does not nudge a worker after a reply posted from another worker', async () => {
    const { storage, memory } = await sharedThread();
    const a = worker(memory);
    const b = worker(memory);
    await a.step();
    await b.step();

    advance(4 * MINUTE);
    await postReply(storage, 'call-1');
    advance(2 * MINUTE);
    // B's response bucket never saw the reply: it ran on another worker, or memory moved it out.
    expect(await b.step()).toBeUndefined();
    advance(3 * MINUTE);
    expect(await b.step()).toContain('It has been 5 minutes');
  });

  it("counts a reply from the agent's own reply tool for every worker", async () => {
    const { memory } = await sharedThread();
    const a = worker(memory);
    const b = worker(memory);
    await a.step();
    await b.step();

    advance(4 * MINUTE);
    a.messageList.add(toolMessage('call-1', REPLY_TOOL_NAME), 'response');
    expect(await a.step()).toBeUndefined();
    advance(2 * MINUTE);
    expect(await b.step()).toBeUndefined();
    advance(3 * MINUTE);
    expect(await b.step()).toContain('It has been 5 minutes');
  });

  it('does not nudge after a reply when observational memory saved it before the step', async () => {
    const { storage, memory } = await sharedThread();
    const w = worker(memory);
    await w.step();

    advance(4 * MINUTE);
    await postReply(storage, 'call-1');
    w.messageList.add(toolMessage('call-1', REPLY_TOOL_NAME), 'response');
    advance(2 * MINUTE);
    // Observational memory runs first at every step after the first and moves the previous
    // step's messages out of the response bucket (packages/memory observation-turn/step.ts).
    const drained = [...w.messageList.clear.input.db(), ...w.messageList.clear.response.db()];
    w.messageList.add(drained, 'memory');
    expect(await w.step()).toBeUndefined();
  });

  it('sends one nudge when two workers take the same step at once', async () => {
    const { memory } = await sharedThread();
    const a = worker(memory);
    const b = worker(memory);
    await a.step();
    await b.step();

    // Both read the clock before either writes it.
    const read = memory.getThreadById.bind(memory);
    let arrived = 0;
    let release!: () => void;
    const bothRead = new Promise<void>(resolve => (release = resolve));
    vi.spyOn(memory, 'getThreadById').mockImplementation(async args => {
      const row = await read(args);
      if (++arrived === 2) release();
      await bothRead;
      return row;
    });
    advance(6 * MINUTE);
    await Promise.all([a.step(), b.step()]);

    expect([...a.signals, ...b.signals]).toHaveLength(1);
  });

  it("starts a new run's clock instead of nudging from an earlier run's", async () => {
    const { memory } = await sharedThread();
    await memory.updateThreadMetadata({
      id: 'thread-1',
      update: () => ({ mastra__channelReplyClock: { runId: 'run-0', quietSince: Date.now() - 60 * MINUTE } }),
    });
    const next = worker(memory, { runId: 'run-2' });

    expect(await next.step()).toBeUndefined();
    advance(4 * MINUTE);
    expect(await next.step()).toBeUndefined();
    advance(MINUTE);
    expect(await next.step()).toContain('It has been 5 minutes');
  });

  it('keeps its own clock when the run has no saved memory thread', async () => {
    const memory = (await new InMemoryStore().getStore('memory'))!;
    const w = worker(memory);

    await w.step();
    advance(4 * MINUTE);
    w.messageList.add(toolMessage('call-1', REPLY_TOOL_NAME), 'response');
    expect(await w.step()).toBeUndefined();
    advance(5 * MINUTE);
    expect(await w.step()).toContain('It has been 5 minutes');
  });

  it('counts from the last reply when storage fails after the clock was shared', async () => {
    const { storage, memory } = await sharedThread();
    const getThreadById = vi.spyOn(memory, 'getThreadById');
    const w = worker(memory);
    getThreadById.mockRejectedValueOnce(new Error('connection reset'));
    await w.step();

    for (let minute = 1; minute <= 8; minute++) {
      advance(MINUTE);
      expect(await w.step()).toBeUndefined();
      if (minute === 4) await postReply(storage, 'call-1');
    }
    advance(MINUTE);
    getThreadById.mockRejectedValueOnce(new Error('connection reset'));
    // Due five minutes after the reply, not nine after the failed first step.
    expect(await w.step()).toContain('It has been 5 minutes');
  });

  it('does not nudge again on the next step after a nudge sent while storage was failing', async () => {
    const { memory } = await sharedThread();
    const getThreadById = vi.spyOn(memory, 'getThreadById');
    const w = worker(memory);
    await w.step();

    advance(5 * MINUTE);
    getThreadById.mockRejectedValueOnce(new Error('connection reset'));
    expect(await w.step()).toContain('It has been 5 minutes');

    // Storage is back, and still holds the clock from before that nudge.
    advance(MINUTE);
    expect(await w.step()).toBeUndefined();
    advance(4 * MINUTE);
    expect(await w.step()).toContain('since you last posted');
  });

  it("does not nudge right after a reply from the agent's own reply tool seen while storage was failing", async () => {
    const { memory } = await sharedThread();
    const getThreadById = vi.spyOn(memory, 'getThreadById');
    const w = worker(memory);
    await w.step();

    advance(4 * MINUTE);
    w.messageList.add(toolMessage('call-1', REPLY_TOOL_NAME), 'response');
    getThreadById.mockRejectedValueOnce(new Error('connection reset'));
    expect(await w.step()).toBeUndefined();

    // Storage is back, and still holds the clock from before that reply.
    advance(MINUTE);
    expect(await w.step()).toBeUndefined();
    advance(4 * MINUTE);
    expect(await w.step()).toContain('since you last posted');
  });

  it('picks the shared clock up again once a missing thread row appears, without a read on every step', async () => {
    const memory = (await new InMemoryStore().getStore('memory'))!;
    const getThreadById = vi.spyOn(memory, 'getThreadById');
    const w = worker(memory);
    await w.step();
    for (let minute = 1; minute <= 4; minute++) {
      advance(MINUTE);
      await w.step();
    }
    expect(getThreadById).toHaveBeenCalledTimes(1);

    // A lagging read replica catches up with the new thread.
    await memory.saveThread({
      thread: { id: 'thread-1', resourceId: 'resource-1', title: 't', createdAt: new Date(), updatedAt: new Date() },
    });
    advance(MINUTE);
    expect(await w.step()).toBeUndefined();
    expect((await memory.getThreadById({ threadId: 'thread-1' }))?.metadata?.mastra__channelReplyClock).toEqual({
      runId: 'run-1',
      quietSince: Date.now(),
    });
  });

  it('lets a signal that fails to send fail the step, and sends it once', async () => {
    const { memory } = await sharedThread();
    const send = vi.fn(async () => {
      throw new Error('stream closed');
    });
    const w = worker(memory, { send });
    await w.step();

    advance(6 * MINUTE);
    await expect(w.step()).rejects.toThrow('stream closed');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not step on for a worker that no longer owns the run', async () => {
    const { memory } = await sharedThread();
    const conflict = new RunFenceConflictError(
      { runId: 'run-1', generation: 1, ownerId: 'worker-a' } as never,
      'updateThreadMetadata',
    );
    vi.spyOn(memory, 'updateThreadMetadata').mockRejectedValueOnce(conflict);
    const w = worker(memory);

    await expect(w.step()).rejects.toBe(conflict);
    expect(w.signals).toEqual([]);
  });

  it('keeps the clock in the memory store of the Mastra instance its channels belong to', async () => {
    const { storage, memory } = await sharedThread();
    const channels = new AgentChannels({
      adapters: { slack: { adapter: { name: 'slack' } as never, replyMode: 'tool' } },
      threadContext: { addSystemMessage: false },
    });
    const agent = new Agent({
      id: 'slack-agent',
      name: 'Slack Agent',
      instructions: 'Help in the thread.',
      model: 'openai/gpt-4o-mini',
      channels,
    });
    new Mastra({ agents: { 'slack-agent': agent }, storage, logger: false });
    const replyMode = channels.getInputProcessors().find(processor => processor.id === 'channel-reply-mode')!;
    const requestContext = new RequestContext();
    requestContext.set(CHAT_CHANNEL_RENDER_CONTEXT_KEY, {
      platform: 'slack',
      textDisplay: 'hidden',
      chatThread: { post: async () => ({}) },
      wrapStream: (stream: unknown) => stream,
    });

    await replyMode.processInputStep!({
      messageList: new MessageList({ threadId: 'thread-1', resourceId: 'resource-1' }),
      tools: {},
      state: {},
      sendSignal: async (signal: unknown) => signal as never,
      runId: 'run-1',
      requestContext,
    } as unknown as ProcessInputStepArgs);

    expect((await memory.getThreadById({ threadId: 'thread-1' }))?.metadata?.mastra__channelReplyClock).toEqual({
      runId: 'run-1',
      quietSince: Date.now(),
    });
  });
});
