import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import type { Adapter, ChatInstance, StateAdapter } from 'chat';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';

import { Agent } from '../../agent';
import { createDurableAgent, DurableAgent } from '../../agent/durable';
import type { MastraDBMessage } from '../../agent/message-list';
import { createSignal } from '../../agent/signals';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import type { MemoryStorage } from '../../storage';
import type { MastraModelOutput } from '../../stream';
import { createTool } from '../../tools';
import { AgentChannels } from '../agent-channels';
import { ChannelSessionRejectedError } from '../errors';
import { delegatedCallKey } from '../formatting';
import { CHAT_CHANNEL_RENDER_CONTEXT_KEY } from '../output-processor';
import type { ChatChannelRenderContext } from '../output-processor';
import type { PendingApprovalRecord } from '../stream-helpers';

// A user clicks Approve/Deny on a tool-approval card after the bot rebuilt (or
// restarted) its AgentChannels. The new instance has no in-memory record of the
// card, so it has to find the pending approval in Memory. That lookup used to
// read only the newest 50 messages, so an approval followed by a long thread was
// silently ignored ("No pending approval found") while its metadata still
// existed. (#29186)

type Decision = { kind: 'approve' | 'deny'; toolCallId: string; runId: string };

// Records decisions at the documented subclass dispatch boundary so the test
// needs no model call. Everything before it (Chat `processAction`, thread
// mapping, Memory lookup, requester check) runs for real.
class RecordingChannels extends AgentChannels {
  readonly decisions: Decision[] = [];
  /** Makes the next approval resume fail, as a storage or model outage would, or with the given error. */
  failNextApproval: boolean | Error = false;
  /** Runs while an approval is resuming, before it is recorded. */
  whileResuming?: (render: ChatChannelRenderContext) => Promise<void>;

  protected override async dispatchApproval(args: {
    runId: string;
    toolCallId: string;
    requestContext: RequestContext;
  }): Promise<void> {
    if (this.failNextApproval) {
      const failure = this.failNextApproval;
      this.failNextApproval = false;
      throw failure instanceof Error ? failure : new Error('resume failed');
    }
    const whileResuming = this.whileResuming;
    this.whileResuming = undefined;
    await whileResuming?.(args.requestContext.get(CHAT_CHANNEL_RENDER_CONTEXT_KEY) as ChatChannelRenderContext);
    this.decisions.push({ kind: 'approve', toolCallId: args.toolCallId, runId: args.runId });
  }

  protected override async dispatchDecline(args: { runId: string; toolCallId: string }): Promise<void> {
    this.decisions.push({ kind: 'deny', toolCallId: args.toolCallId, runId: args.runId });
  }
}

const THREAD_ID = 'memory-thread';
const RESOURCE_ID = 'alice';
const EXTERNAL_THREAD_ID = 'mock:room:thread';
const when = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));

type FakeAdapter = Adapter & { chat?: ChatInstance };

function createAdapter(isDM = true): FakeAdapter {
  const adapter = {
    name: 'mock',
    userName: 'mock-bot',
    async initialize(chat: ChatInstance) {
      adapter.chat = chat;
    },
    async disconnect() {},
    channelIdFromThreadId: () => 'mock:room',
    isDM: () => isDM,
    async editMessage() {
      return { id: 'approval-card', threadId: EXTERNAL_THREAD_ID, raw: {} };
    },
  } as unknown as FakeAdapter;
  return adapter;
}

function createState(): StateAdapter {
  return { async connect() {}, async disconnect() {} } as unknown as StateAdapter;
}

function assistant(id: string, n: number, metadata: Record<string, unknown> = {}): MastraDBMessage {
  return {
    id,
    threadId: THREAD_ID,
    resourceId: RESOURCE_ID,
    role: 'assistant',
    type: 'text',
    createdAt: when(n),
    content: { format: 2, parts: [{ type: 'text', text: id }], metadata },
  };
}

function user(id: string, n: number, userId: string): MastraDBMessage {
  return {
    id,
    threadId: THREAD_ID,
    resourceId: RESOURCE_ID,
    role: 'user',
    type: 'text',
    createdAt: when(n),
    content: {
      format: 2,
      parts: [{ type: 'text', text: id }],
      providerMetadata: { mastra: { channels: { mock: { author: { userId } } } } },
    },
  };
}

// The same message as a live agent-controller session stores it.
function userSignal(id: string, n: number, userId: string, attributes?: Record<string, string>): MastraDBMessage {
  return createSignal({
    id,
    type: 'user',
    tagName: 'user',
    contents: id,
    createdAt: when(n),
    attributes,
    providerOptions: { mastra: { channels: { mock: { author: { userId } } } } },
  }).toDBMessage({ threadId: THREAD_ID, resourceId: RESOURCE_ID });
}

// A message that was in the platform thread before the agent was first mentioned there.
function threadHistory(id: string, n: number, userId: string): MastraDBMessage {
  return userSignal(id, n, userId, { source: 'thread-history' });
}

const storedAsks = [
  ['a user row', user],
  ['a user signal', userSignal],
] as const;

function pending(toolCallId: string, runId: string) {
  return { pendingToolApprovals: { [toolCallId]: { toolCallId, runId, toolName: 'refund', args: { amount: 10 } } } };
}

// The assistant message that called a tool needing approval, as the agent
// stores it: the tool call part plus the pending entry in its metadata.
function pendingToolCall(id: string, n: number, toolCallId: string, runId: string): MastraDBMessage {
  return {
    ...assistant(id, n),
    content: {
      format: 2,
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: { state: 'call', toolCallId, toolName: 'refund', args: { amount: 10 } },
        },
      ],
      metadata: pending(toolCallId, runId),
    },
  };
}

// The assistant message that called the tool. Once the approval is answered,
// its pending entry is removed from this message's metadata.
function answeredToolCall(id: string, n: number, toolCallId: string): MastraDBMessage {
  return {
    ...assistant(id, n),
    content: {
      format: 2,
      parts: [
        {
          type: 'tool-invocation',
          toolInvocation: { state: 'result', toolCallId, toolName: 'refund', args: { amount: 10 }, result: 'ok' },
        },
      ],
    },
  };
}

function filler(count: number, startAt: number): MastraDBMessage[] {
  return Array.from({ length: count }, (_, i) => assistant(`filler-${startAt + i}`, startAt + i));
}

describe('tool approval after AgentChannels is rebuilt (#29186)', () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  async function setup(
    messages: MastraDBMessage[],
    // `'default'` leaves the option unset.
    toolApprovers?: 'requester' | 'anyone' | 'default',
    { isDM = true }: { isDM?: boolean } = {},
  ) {
    const store = new InMemoryStore({ id: 'approval-history' });
    const agent = new Agent({
      id: 'approval-owner',
      name: 'Approval owner',
      instructions: 'unused',
      model: 'openai/gpt-4.1',
    });
    const mastra = new Mastra({
      agents: { [agent.id]: agent },
      storage: store,
      workers: false,
      scheduler: { enabled: false },
      logger: false,
    });
    const memory = (await store.getStore('memory')) as MemoryStorage;
    await memory.saveThread({
      thread: {
        id: THREAD_ID,
        resourceId: RESOURCE_ID,
        title: 'Support thread',
        createdAt: when(0),
        updatedAt: when(0),
        metadata: {
          channel_platform: 'mock',
          channel_externalThreadId: EXTERNAL_THREAD_ID,
          channel_externalChannelId: 'mock:room',
          channel_ownerId: agent.id,
        },
      },
    });
    await memory.saveMessages({ messages });

    const adapter = createAdapter(isDM);
    const original = new RecordingChannels({
      // The history lookup only runs to find who asked, so these cards answer to the requester.
      adapters: {
        mock: {
          adapter,
          gateway: false,
          toolApprovers: toolApprovers === 'default' ? undefined : (toolApprovers ?? 'requester'),
        },
      },
      state: createState(),
      tools: false,
    });
    agent.setChannels(original);
    await original.initialize(mastra);

    // Rebuild with the pattern documented on `channelConfig`, reusing the same
    // adapter and StateAdapter. The replacement starts with no card cache.
    const replacement = new RecordingChannels({ ...original.channelConfig });
    agent.setChannels(replacement);
    await replacement.initialize(mastra);

    cleanup = async () => {
      await replacement.sdk?.shutdown();
      await mastra.shutdown();
    };

    const click = async (actionId: string, userId: string, value?: string) => {
      await adapter.chat!.processAction(
        {
          actionId,
          value,
          adapter,
          threadId: EXTERNAL_THREAD_ID,
          messageId: 'approval-card',
          user: { userId, userName: userId, fullName: userId, isBot: false, isMe: false },
          raw: {},
        },
        undefined,
      );
    };

    return { replacement, memory, click };
  }

  it('approves a pending refund whose approval is older than the newest 50 messages', async () => {
    const { replacement, memory, click } = await setup([
      user('ask', 0, 'alice'),
      pendingToolCall('approval-metadata', 1, 'older-pending', 'older-run'),
      ...filler(60, 2),
      pendingToolCall('recent-approval-metadata', 62, 'recent-pending', 'recent-run'),
    ]);

    await click('tool_approve:recent-pending', 'alice');
    await click('tool_approve:older-pending', 'alice');

    expect(replacement.decisions).toEqual([
      { kind: 'approve', toolCallId: 'recent-pending', runId: 'recent-run' },
      { kind: 'approve', toolCallId: 'older-pending', runId: 'older-run' },
    ]);
    // The lookup only reads; the persisted approval is untouched.
    const { messages } = await memory.listMessagesById({ messageIds: ['approval-metadata'] });
    expect(messages[0]?.content.metadata).toEqual(pending('older-pending', 'older-run'));
  });

  it.each(['anyone', 'requester'] as const)(
    "ignores a click on a sub-agent's earlier card once its next approval waits (%s, #30443)",
    async toolApprovers => {
      const stored = pendingToolCall('approval-metadata', 1, 'delegation', 'run');
      const entry = pending('delegation', 'run').pendingToolApprovals.delegation;
      stored.content.metadata = { pendingToolApprovals: { delegation: { ...entry, delegatedToolCallId: 'second' } } };
      const { replacement, click } = await setup([user('ask', 0, 'alice'), stored], toolApprovers);
      const value = (delegatedToolCallId: string) =>
        JSON.stringify({ toolName: 'refund', call: delegatedCallKey(delegatedToolCallId) });

      await click('tool_approve:delegation', 'alice', value('first'));
      await click('tool_deny:delegation', 'alice', value('first'));
      expect(replacement.decisions).toEqual([]);

      await click('tool_approve:delegation', 'alice', value('second'));
      expect(replacement.decisions).toEqual([{ kind: 'approve', toolCallId: 'delegation', runId: 'run' }]);
    },
  );

  const subAgentApproval = (delegatedToolCallId: string) => {
    const stored = pendingToolCall('approval-metadata', 1, 'delegation', 'run');
    const entry = pending('delegation', 'run').pendingToolApprovals.delegation;
    stored.content.metadata = {
      pendingToolApprovals: { delegation: { ...entry, toolName: 'refund', delegatedToolCallId } },
    };
    return stored;
  };
  const subAgentCard = (delegatedToolCallId: string) =>
    JSON.stringify({ toolName: 'refund', call: delegatedCallKey(delegatedToolCallId) });

  it('approves the current card when this instance remembers an earlier one', async () => {
    const { replacement, click } = await setup([user('ask', 0, 'alice'), subAgentApproval('second')], 'anyone');
    (replacement as any).pendingApprovalCards.set('delegation', {
      messageId: 'approval-card',
      displayName: 'refund',
      argsSummary: '',
      startedAt: 0,
      runId: 'run',
      toolName: 'refund',
      delegatedToolCallId: 'first',
    });

    await click('tool_approve:delegation', 'alice', subAgentCard('first'));
    expect(replacement.decisions).toEqual([]);
    await click('tool_approve:delegation', 'alice', subAgentCard('second'));
    expect(replacement.decisions).toMatchObject([{ kind: 'approve', toolCallId: 'delegation' }]);
  });

  it("ignores a repeated click on the delegation's own card once its sub-agent waits", async () => {
    const { replacement, click } = await setup([user('ask', 0, 'alice'), subAgentApproval('first')], 'anyone');
    await click('tool_approve:delegation', 'alice', JSON.stringify({ toolName: 'agent-billing', argsSummary: '' }));
    expect(replacement.decisions).toEqual([]);
  });

  it("sends on a click on a sub-agent's card when the saved message never got its approval", async () => {
    const stored = pendingToolCall('approval-metadata', 1, 'delegation', 'run');
    stored.content.metadata = {};
    const { replacement, click } = await setup([user('ask', 0, 'alice'), stored], 'anyone');
    await click('tool_approve:delegation', 'alice', subAgentCard('first'));
    expect(replacement.decisions).toMatchObject([{ kind: 'approve', toolCallId: 'delegation' }]);
  });

  it("reads history once for repeated clicks on a sub-agent's earlier card", async () => {
    const { replacement, memory, click } = await setup([user('ask', 0, 'alice'), subAgentApproval('second')], 'anyone');
    const listMessages = vi.spyOn(memory, 'listMessages');
    await click('tool_approve:delegation', 'alice', subAgentCard('first'));
    const reads = listMessages.mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    await click('tool_approve:delegation', 'alice', subAgentCard('first'));
    expect(listMessages).toHaveBeenCalledTimes(reads);
    expect(replacement.decisions).toEqual([]);
  });

  it("accepts a custom card that words the sub-agent's tool its own way", async () => {
    const { replacement, click } = await setup([user('ask', 0, 'alice'), subAgentApproval('first')], 'anyone');
    (replacement as any).pendingApprovalCards.set('delegation', {
      messageId: 'approval-card',
      displayName: 'refund',
      argsSummary: '',
      startedAt: 0,
      runId: 'run',
      toolName: 'refund',
      delegatedToolCallId: 'first',
    });
    await click('tool_approve:delegation', 'alice', JSON.stringify({ toolName: 'Issue refund', argsSummary: '10' }));
    expect(replacement.decisions).toMatchObject([{ kind: 'approve', toolCallId: 'delegation' }]);
  });

  it('does not let an earlier card decide who may answer the current one', async () => {
    const { replacement, click } = await setup([user('ask', 0, 'alice'), subAgentApproval('second')], 'anyone');
    (replacement as any).pendingApprovalCards.set('delegation', {
      messageId: 'approval-card',
      displayName: 'refund',
      argsSummary: '',
      startedAt: 0,
      runId: 'run',
      toolName: 'refund',
      delegatedToolCallId: 'first',
      requesterId: 'alice',
      requesterOnly: true,
    });
    await click('tool_approve:delegation', 'bob', subAgentCard('second'));
    expect(replacement.decisions).toMatchObject([{ kind: 'approve', toolCallId: 'delegation' }]);
  });

  it("reads history again for a sub-agent's card it did not find before", async () => {
    const { replacement, memory, click } = await setup([user('ask', 0, 'alice')], 'anyone');
    await click('tool_approve:delegation', 'alice', subAgentCard('first'));
    expect(replacement.decisions).toHaveLength(1);
    await memory.saveMessages({ messages: [subAgentApproval('second')] });
    await click('tool_approve:delegation', 'alice', subAgentCard('first'));
    expect(replacement.decisions).toHaveLength(1);
  });

  it("sends on a click on a sub-agent's card when history has no trace of it", async () => {
    const { replacement, click } = await setup([user('ask', 0, 'alice')], 'anyone');
    await click(
      'tool_approve:delegation',
      'alice',
      JSON.stringify({ toolName: 'refund', call: delegatedCallKey('first') }),
    );
    expect(replacement.decisions).toMatchObject([{ kind: 'approve', toolCallId: 'delegation' }]);
  });

  describe('a card whose button had no room for the arguments', () => {
    const shortened = JSON.stringify({ toolName: 'refund' });
    const stored = () => [user('ask', 0, 'alice'), pendingToolCall('approval-metadata', 1, 'call-1', 'run-1')];

    it.each([
      ['takes a click on a plain tool', shortened, 1],
      // Without the history, nothing says whether the sub-agent has moved on to another call.
      ["refuses a click on a sub-agent's tool", subAgentCard('first'), 0],
    ])('%s when the history cannot be read', async (_case, value, decisions) => {
      const { replacement, memory, click } = await setup(stored(), 'anyone');
      vi.spyOn(memory, 'listMessages').mockRejectedValue(new Error('storage is down'));
      await click('tool_approve:call-1', 'alice', value);
      expect(replacement.decisions).toHaveLength(decisions);
    });

    it('reads the history once for repeated clicks from someone who may not answer', async () => {
      const { replacement, memory, click } = await setup(stored(), 'requester');
      const listMessages = vi.spyOn(memory, 'listMessages');
      await click('tool_approve:call-1', 'mallory', shortened);
      const reads = listMessages.mock.calls.length;
      expect(reads).toBeGreaterThan(0);
      for (let i = 0; i < 4; i++) await click('tool_approve:call-1', 'mallory', shortened);
      expect(listMessages).toHaveBeenCalledTimes(reads);
      expect(replacement.decisions).toEqual([]);
    });

    it('can be answered again after a failed attempt, even when the history looks answered', async () => {
      const answered = [user('ask', 0, 'alice'), answeredToolCall('approval-metadata', 1, 'call-1')];
      const { replacement, click } = await setup(answered, 'anyone');
      replacement.failNextApproval = true;
      await click('tool_approve:call-1', 'alice', shortened);
      expect(replacement.decisions).toEqual([]);
      await click('tool_approve:call-1', 'alice', shortened);
      expect(replacement.decisions).toHaveLength(1);
    });
  });

  it('denies a pending approval that sits hundreds of messages back', async () => {
    const { replacement, click } = await setup([
      user('ask', 0, 'alice'),
      pendingToolCall('approval-metadata', 1, 'old-pending', 'old-run'),
      ...filler(400, 2),
    ]);

    await click('tool_deny:old-pending', 'alice');

    expect(replacement.decisions).toEqual([{ kind: 'deny', toolCallId: 'old-pending', runId: 'old-run' }]);
  });

  it('still only lets the original requester answer an old approval', async () => {
    const { replacement, click } = await setup([
      user('ask', 0, 'alice'),
      pendingToolCall('approval-metadata', 1, 'older-pending', 'older-run'),
      ...filler(120, 2),
    ]);

    await click('tool_approve:older-pending', 'mallory');
    expect(replacement.decisions).toEqual([]);

    await click('tool_approve:older-pending', 'alice');
    expect(replacement.decisions).toEqual([{ kind: 'approve', toolCallId: 'older-pending', runId: 'older-run' }]);
  });

  it('finds the requester when their message falls just past the approval in the next batch of history', async () => {
    // Placed so the approval is the oldest message in one 50-message read and
    // the user turn that triggered it is the newest message of the next.
    const { replacement, click } = await setup([
      user('ask', 0, 'alice'),
      pendingToolCall('approval-metadata', 1, 'edge-pending', 'edge-run'),
      ...filler(49, 2),
    ]);

    await click('tool_approve:edge-pending', 'mallory');
    expect(replacement.decisions).toEqual([]);

    await click('tool_approve:edge-pending', 'alice');
    expect(replacement.decisions).toEqual([{ kind: 'approve', toolCallId: 'edge-pending', runId: 'edge-run' }]);
  });

  // Two people spoke in the turn that triggered the tool. With 49 newer
  // messages that turn sits wholly in the next batch of history; with 48 it
  // is split, Alice ending one batch and Bob starting the next.
  const ambiguousAcrossBatches = (newer = 49) => [
    user('ask-bob', 0, 'bob'),
    user('ask-alice', 1, 'alice'),
    pendingToolCall('approval-metadata', 2, 'shared-pending', 'shared-run'),
    ...filler(newer, 3),
  ];

  it.each([
    ['in the next batch of history', 49],
    ['split across two batches of history', 48],
  ])('lets no one answer an old approval when two people spoke in the turn that triggered it, %s', async (_, newer) => {
    const { replacement, click } = await setup(ambiguousAcrossBatches(newer));

    await click('tool_approve:shared-pending', 'alice');
    await click('tool_deny:shared-pending', 'bob');

    expect(replacement.decisions).toEqual([]);
  });

  it('lets the requester answer a card this instance posted when the store kept no pending entry', async () => {
    // The tool call as a store that never updates a saved message keeps it: no pending entry.
    const call = pendingToolCall('approval-metadata', 1, 'kept-pending', 'kept-run');
    delete call.content.metadata;
    const { replacement, click } = await setup([user('ask', 0, 'alice'), call]);
    // What posting the card stores on this instance, without who asked.
    replacement['pendingApprovalCards'].set('kept-pending', {
      messageId: 'approval-card',
      displayName: 'refund',
      argsSummary: '',
      startedAt: Date.now(),
      runId: 'kept-run',
      toolName: 'refund',
      args: { amount: 10 },
    });

    await click('tool_approve:kept-pending', 'mallory');
    expect(replacement.decisions).toEqual([]);

    await click('tool_approve:kept-pending', 'alice');
    expect(replacement.decisions).toEqual([{ kind: 'approve', toolCallId: 'kept-pending', runId: 'kept-run' }]);
  });

  // Alice asked, but one message in the turn was saved without its author.
  const partlyUnattributed = () => {
    const unattributed = user('ask-more', 1, 'nobody');
    delete unattributed.content.providerMetadata;
    return [
      user('ask', 0, 'alice'),
      unattributed,
      pendingToolCall('approval-metadata', 2, 'partial-pending', 'partial-run'),
    ];
  };

  it('lets no one in a shared channel answer when part of the request names no author', async () => {
    const { replacement, click } = await setup(partlyUnattributed(), 'requester', { isDM: false });

    await click('tool_approve:partial-pending', 'alice');
    await click('tool_deny:partial-pending', 'alice');
    await click('tool_approve:partial-pending', 'mallory');

    expect(replacement.decisions).toEqual([]);
  });

  it('lets no one in a shared channel answer a card this instance posted when part of the request names no author', async () => {
    const { replacement, click } = await setup(partlyUnattributed(), 'requester', { isDM: false });
    // What posting the card stores on this instance, with who asked.
    replacement['pendingApprovalCards'].set('partial-pending', {
      messageId: 'approval-card',
      displayName: 'refund',
      argsSummary: '',
      startedAt: Date.now(),
      runId: 'partial-run',
      toolName: 'refund',
      args: { amount: 10 },
      requesterId: 'alice',
    });

    await click('tool_approve:partial-pending', 'alice');
    await click('tool_deny:partial-pending', 'alice');

    expect(replacement.decisions).toEqual([]);
  });

  it('lets the requester in a shared channel answer a card this instance posted for a clear request', async () => {
    const { replacement, click } = await setup(
      [user('ask', 0, 'alice'), pendingToolCall('approval-metadata', 1, 'clear-pending', 'clear-run')],
      'requester',
      { isDM: false },
    );
    replacement['pendingApprovalCards'].set('clear-pending', {
      messageId: 'approval-card',
      displayName: 'refund',
      argsSummary: '',
      startedAt: Date.now(),
      runId: 'clear-run',
      toolName: 'refund',
      args: { amount: 10 },
      requesterId: 'alice',
    });

    await click('tool_approve:clear-pending', 'mallory');
    await click('tool_approve:clear-pending', 'alice');

    expect(replacement.decisions).toEqual([{ kind: 'approve', toolCallId: 'clear-pending', runId: 'clear-run' }]);
  });

  it.each(storedAsks)(
    'lets only the requester in a shared channel answer after thread history, asking with %s',
    async (_label, ask) => {
      const { replacement, click } = await setup(
        [
          threadHistory('older-1', 0, 'bob'),
          threadHistory('older-2', 1, 'carol'),
          ask('ask', 2, 'alice'),
          pendingToolCall('approval-metadata', 3, 'call-1', 'run-1'),
        ],
        'requester',
        { isDM: false },
      );

      await click('tool_approve:call-1', 'bob');
      expect(replacement.decisions).toEqual([]);

      await click('tool_approve:call-1', 'alice');
      expect(replacement.decisions).toEqual([{ kind: 'approve', toolCallId: 'call-1', runId: 'run-1' }]);
    },
  );

  it('lets the person in a direct message answer when part of their request names no author', async () => {
    const { replacement, click } = await setup(partlyUnattributed(), 'requester');

    await click('tool_deny:partial-pending', 'alice');

    expect(replacement.decisions).toEqual([{ kind: 'deny', toolCallId: 'partial-pending', runId: 'partial-run' }]);
  });

  it('lets anyone in a shared channel answer that request by default', async () => {
    const { replacement, click } = await setup(partlyUnattributed(), 'default', { isDM: false });

    await click('tool_approve:partial-pending', 'mallory');

    expect(replacement.decisions).toEqual([{ kind: 'approve', toolCallId: 'partial-pending', runId: undefined }]);
  });

  it('lets anyone answer that old approval when the channel allows any approver, without reading history', async () => {
    const { replacement, memory, click } = await setup(ambiguousAcrossBatches(), 'anyone');
    const listMessages = vi.spyOn(memory, 'listMessages');

    await click('tool_deny:shared-pending', 'bob');

    // Core finds the run from the thread and tool call.
    expect(replacement.decisions).toEqual([{ kind: 'deny', toolCallId: 'shared-pending', runId: undefined }]);
    expect(listMessages).not.toHaveBeenCalled();
  });

  it('stops reading history once a recent approval and its request are found', async () => {
    const { replacement, memory, click } = await setup([
      ...filler(400, 0),
      user('ask', 400, 'alice'),
      pendingToolCall('approval-metadata', 401, 'recent-pending', 'recent-run'),
      ...filler(10, 402),
    ]);
    const reads = vi.spyOn(memory, 'listMessages');

    await click('tool_approve:recent-pending', 'alice');

    expect(replacement.decisions).toEqual([{ kind: 'approve', toolCallId: 'recent-pending', runId: 'recent-run' }]);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('stops reading history at the tool call when its approval was already answered', async () => {
    const { replacement, memory, click } = await setup([
      ...filler(400, 0),
      user('ask', 400, 'alice'),
      answeredToolCall('refund-call', 401, 'answered-call'),
      ...filler(60, 402),
    ]);
    const reads = vi.spyOn(memory, 'listMessages');

    await click('tool_approve:answered-call', 'alice');

    expect(replacement.decisions).toEqual([]);
    // 60 newer messages fill the first read; the tool call is in the second.
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('ignores a click for an approval that is no longer pending anywhere in a long thread', async () => {
    const { replacement, click } = await setup([user('ask', 0, 'alice'), ...filler(150, 1)]);

    await click('tool_approve:resolved-earlier', 'alice');

    expect(replacement.decisions).toEqual([]);
  });
});

// Without a card cache every click falls back to reading history, and that read
// runs before the requester check. Lookup results are kept per card, so
// clicking a card again, by anyone, does not read the thread again.

const SECOND_THREAD_ID = 'memory-thread-2';
const SECOND_EXTERNAL_THREAD_ID = 'mock:room:thread-2';

// The same messages in the second thread. Providers with sequential tool call
// ids (`call_0`, ...) reuse ids across threads, so tool call ids are kept.
function inSecondThread(messages: MastraDBMessage[]): MastraDBMessage[] {
  return messages.map(m => ({ ...m, id: `t2-${m.id}`, threadId: SECOND_THREAD_ID }));
}
describe('repeated clicks on an approval card after a rebuild', () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    await cleanup?.();
    cleanup = undefined;
  });

  async function setup(messages: MastraDBMessage[], secondThread: MastraDBMessage[] = []) {
    const store = new InMemoryStore({ id: 'approval-repeat-clicks' });
    const agent = new Agent({
      id: 'approval-owner',
      name: 'Approval owner',
      instructions: 'unused',
      model: 'openai/gpt-4.1',
    });
    const mastra = new Mastra({
      agents: { [agent.id]: agent },
      storage: store,
      workers: false,
      scheduler: { enabled: false },
      logger: false,
    });
    const memory = (await store.getStore('memory')) as MemoryStorage;
    await memory.saveThread({
      thread: {
        id: THREAD_ID,
        resourceId: RESOURCE_ID,
        title: 'Support thread',
        createdAt: when(0),
        updatedAt: when(0),
        metadata: {
          channel_platform: 'mock',
          channel_externalThreadId: EXTERNAL_THREAD_ID,
          channel_externalChannelId: 'mock:room',
          channel_ownerId: agent.id,
        },
      },
    });
    await memory.saveThread({
      thread: {
        id: SECOND_THREAD_ID,
        resourceId: RESOURCE_ID,
        title: 'Second support thread',
        createdAt: when(0),
        updatedAt: when(0),
        metadata: {
          channel_platform: 'mock',
          channel_externalThreadId: SECOND_EXTERNAL_THREAD_ID,
          channel_externalChannelId: 'mock:room',
          channel_ownerId: agent.id,
        },
      },
    });
    await memory.saveMessages({ messages: [...messages, ...inSecondThread(secondThread)] });

    const adapter = createAdapter();
    // A fresh instance, as after a restart: no approval card is cached.
    const channels = new RecordingChannels({
      adapters: { mock: { adapter, gateway: false, toolApprovers: 'requester' } },
      state: createState(),
      tools: false,
    });
    agent.setChannels(channels);
    await channels.initialize(mastra);
    cleanup = async () => {
      await channels.sdk?.shutdown();
      await mastra.shutdown();
    };

    const reads = vi.spyOn(memory, 'listMessages');
    const click = (
      actionId: string,
      userId: string,
      { card = 'approval-card', thread = EXTERNAL_THREAD_ID }: { card?: string; thread?: string } = {},
    ) =>
      adapter.chat!.processAction(
        {
          actionId,
          adapter,
          threadId: thread,
          messageId: card,
          user: { userId, userName: userId, fullName: userId, isBot: false, isMe: false },
          raw: {},
        },
        undefined,
      );

    return { channels, memory, reads, click };
  }

  const deepApproval = () => [
    user('ask', 0, 'alice'),
    pendingToolCall('approval-metadata', 1, 'deep-pending', 'deep-run'),
    ...filler(400, 2),
  ];

  it('reads history once for a deep approval however often another user clicks it, then lets the requester answer', async () => {
    const { channels, reads, click } = await setup(deepApproval());

    await click('tool_approve:deep-pending', 'mallory');
    const oneScan = reads.mock.calls.length;
    // 402 messages, 50 per page.
    expect(oneScan).toBe(9);

    for (let i = 0; i < 5; i++) {
      await click('tool_approve:deep-pending', 'mallory');
      await click('tool_deny:deep-pending', 'mallory');
    }
    expect(channels.decisions).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(oneScan);

    await click('tool_approve:deep-pending', 'alice');
    expect(channels.decisions).toEqual([{ kind: 'approve', toolCallId: 'deep-pending', runId: 'deep-run' }]);
    expect(reads).toHaveBeenCalledTimes(oneScan);
  });

  it('shares one history read between clicks that arrive at the same time', async () => {
    const { channels, reads, click } = await setup(deepApproval());

    await Promise.all([
      click('tool_approve:deep-pending', 'mallory'),
      click('tool_deny:deep-pending', 'mallory'),
      click('tool_approve:deep-pending', 'eve'),
    ]);

    expect(channels.decisions).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(9);
  });

  it('reads history once for repeated clicks on a card it cannot find', async () => {
    const { channels, reads, click } = await setup([user('ask', 0, 'alice'), ...filler(400, 1)]);

    for (let i = 0; i < 5; i++) await click('tool_approve:unknown-call', 'alice');

    expect(channels.decisions).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(9);
  });

  it('reads history once for repeated clicks on an approval that was already answered', async () => {
    const { channels, reads, click } = await setup([
      user('ask', 0, 'alice'),
      answeredToolCall('refund-call', 1, 'answered-call'),
      ...filler(400, 2),
    ]);

    for (let i = 0; i < 5; i++) await click('tool_approve:answered-call', 'alice');

    expect(channels.decisions).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(9);
  });

  it('keeps the card answerable when resuming the run fails', async () => {
    const { channels, reads, click } = await setup(deepApproval());
    channels.failNextApproval = true;

    await click('tool_approve:deep-pending', 'alice');
    expect(channels.decisions).toEqual([]);

    await click('tool_approve:deep-pending', 'alice');
    expect(channels.decisions).toEqual([{ kind: 'approve', toolCallId: 'deep-pending', runId: 'deep-run' }]);
    expect(reads).toHaveBeenCalledTimes(9);
  });

  it('keeps the card answerable when the session resolver refuses a click', async () => {
    const { channels, click } = await setup(deepApproval());
    // A refusal is about this click, not the run, even if its message reads like a missing snapshot.
    channels.failNextApproval = new ChannelSessionRejectedError('No snapshot found for this session');

    await click('tool_approve:deep-pending', 'alice');
    expect(channels.decisions).toEqual([]);

    await click('tool_approve:deep-pending', 'alice');
    expect(channels.decisions).toEqual([{ kind: 'approve', toolCallId: 'deep-pending', runId: 'deep-run' }]);
  });

  it('finds an approval saved after an earlier click missed it, once the miss expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { channels, memory, reads, click } = await setup([user('ask', 0, 'alice'), ...filler(10, 1)]);

    await click('tool_approve:late-pending', 'alice');
    // Another instance persists the approval after this one looked.
    await memory.saveMessages({
      messages: [user('ask-again', 11, 'alice'), pendingToolCall('late-approval', 12, 'late-pending', 'late-run')],
    });
    await click('tool_approve:late-pending', 'alice');
    expect(channels.decisions).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 61_000);
    await click('tool_approve:late-pending', 'alice');
    expect(channels.decisions).toEqual([{ kind: 'approve', toolCallId: 'late-pending', runId: 'late-run' }]);
  });

  it('keeps one lookup per card when two threads reuse the same tool call id', async () => {
    const { channels, reads, click } = await setup(deepApproval(), deepApproval());
    const second = { thread: SECOND_EXTERNAL_THREAD_ID };

    for (let i = 0; i < 3; i++) {
      await click('tool_approve:deep-pending', 'mallory');
      await click('tool_approve:deep-pending', 'mallory', second);
    }
    expect(channels.decisions).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(18);

    // Answering the second thread's card reseeds it, as a resumed run does;
    // that must not cost the first thread another read.
    channels.whileResuming = async render => {
      const { toolCallId, messageId } = render.approvalContext!;
      render.onApprovalPosted(toolCallId, { messageId, displayName: '', argsSummary: '', startedAt: Date.now() });
    };
    await click('tool_approve:deep-pending', 'alice', second);
    expect(channels.decisions).toEqual([{ kind: 'approve', toolCallId: 'deep-pending', runId: 'deep-run' }]);

    await click('tool_approve:deep-pending', 'mallory');
    expect(channels.decisions).toHaveLength(1);
    expect(reads).toHaveBeenCalledTimes(18);
  });

  it('looks up a new card fresh when a later run in the thread reuses a tool call id', async () => {
    const { channels, memory, click } = await setup([
      user('ask', 0, 'alice'),
      pendingToolCall('first-call', 1, 'call_0', 'first-run'),
      ...filler(60, 2),
    ]);

    await click('tool_approve:call_0', 'bob', { card: 'first-card' });
    expect(channels.decisions).toEqual([]);

    // Another instance answers the first approval, then a new run by Bob asks
    // for approval again under the same id and posts a new card.
    await memory.saveMessages({
      messages: [
        answeredToolCall('first-call', 1, 'call_0'),
        user('ask-bob', 62, 'bob'),
        pendingToolCall('second-call', 63, 'call_0', 'second-run'),
      ],
    });

    await click('tool_approve:call_0', 'bob', { card: 'second-card' });
    expect(channels.decisions).toEqual([{ kind: 'approve', toolCallId: 'call_0', runId: 'second-run' }]);
  });
});

// The clicks below answer a real Agent run through `sendToolApproval`, so
// core's own resume rules decide what a second answer
// does: only one resume of a suspended run can execute it, and a resume that
// fails before the run starts hands the suspension back.
describe('approval clicks that resume a real agent run', () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanup?.();
    cleanup = undefined;
  });

  const TOOL_CALL_ID = 'refund-call';
  const SECOND_TOOL_CALL_ID = 'second-refund-call';

  /**
   * `secondApproval`: once the first refund runs, the agent asks to approve another.
   * `durable`: run the agent through a `DurableAgent` wrapper.
   * `hidden`: the adapter keeps tool calls out of the thread (`toolDisplay: 'hidden'`).
   * `isDM`: the conversation is a direct message.
   */
  async function setup({
    secondApproval = false,
    durable = false,
    hidden = false,
    isDM = true,
  }: { secondApproval?: boolean; durable?: boolean; hidden?: boolean; isDM?: boolean } = {}) {
    const refunds: number[] = [];
    // The agent's current settings: false once the tool is set to Deny.
    const available = { refund: true };
    const refund = createTool({
      id: 'refund',
      description: 'Refund an order. Requires approval.',
      inputSchema: z.object({ amount: z.number() }),
      requireApproval: true,
      execute: async ({ amount }) => {
        refunds.push(amount);
        return { refunded: amount };
      },
    });
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        const results = JSON.stringify(prompt).split('tool-result').length - 1;
        const chunks =
          secondApproval && results === 1
            ? [
                { type: 'tool-call', toolCallId: SECOND_TOOL_CALL_ID, toolName: 'refund', input: '{"amount":20}' },
                {
                  type: 'finish',
                  finishReason: 'tool-calls',
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                },
              ]
            : results > 0
              ? [
                  { type: 'text-start', id: 't' },
                  { type: 'text-delta', id: 't', delta: 'Done.' },
                  { type: 'text-end', id: 't' },
                  { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
                ]
              : [
                  { type: 'tool-call', toolCallId: TOOL_CALL_ID, toolName: 'refund', input: '{"amount":10}' },
                  {
                    type: 'finish',
                    finishReason: 'tool-calls',
                    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                  },
                ];
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...chunks] as any),
        };
      },
    });
    const store = new InMemoryStore({ id: 'approval-real-agent' });
    // One server: its own agent, Mastra and pubsub, over the shared store.
    const startServer = () => {
      const baseAgent = new Agent({
        id: 'approval-owner',
        name: 'Approval owner',
        instructions: 'Refund orders when asked.',
        model,
        tools: () => (available.refund ? { refund } : {}),
        memory: new MockMemory({ storage: store }),
      });
      const agent = durable ? createDurableAgent({ agent: baseAgent }) : baseAgent;
      const mastra = new Mastra({
        agents: { [agent.id]: agent },
        storage: store,
        workers: false,
        scheduler: { enabled: false },
        logger: false,
      });
      return { agent, mastra };
    };
    const { agent, mastra } = startServer();
    const loopWorkflowName = durable ? 'durable-agentic-loop' : 'agentic-loop';
    const memory = (await store.getStore('memory')) as MemoryStorage;
    const workflows = (await store.getStore('workflows'))!;
    await memory.saveThread({
      thread: {
        id: THREAD_ID,
        resourceId: RESOURCE_ID,
        title: 'Support thread',
        createdAt: when(0),
        updatedAt: when(0),
        metadata: {
          channel_platform: 'mock',
          channel_externalThreadId: EXTERNAL_THREAD_ID,
          channel_externalChannelId: 'mock:room',
          channel_ownerId: agent.id,
        },
      },
    });

    // Alice asks for a refund; the run suspends on the approval and the agent
    // stores the pending entry with its assistant message.
    const memoryOptions = { memory: { thread: THREAD_ID, resource: RESOURCE_ID } };
    const loopStatus = async (id: string) =>
      (await workflows.loadWorkflowSnapshot({ workflowName: loopWorkflowName, runId: id }))?.status;
    // Read a run's stream until it waits on an approval or finishes. A durable
    // stream stays open while its run is suspended, so stop at the approval.
    const untilWaiting = async (id: string, output: MastraModelOutput<any>) => {
      for await (const chunk of output.fullStream) {
        if (durable && chunk.type === 'tool-call-approval') break;
      }
      await vi.waitFor(async () => expect([undefined, 'suspended']).toContain(await loopStatus(id)));
    };
    let runId: string;
    if (agent instanceof DurableAgent) {
      const started = await agent.stream('Refund my order', memoryOptions);
      runId = started.runId;
      await untilWaiting(runId, started.output);
    } else {
      const started = await agent.stream('Refund my order', memoryOptions);
      runId = started.runId;
      await untilWaiting(runId, started);
    }
    expect(await loopStatus(runId)).toBe('suspended');
    // Mark the request as Alice's, as an inbound channel message would be.
    const { messages } = await memory.listMessages({ threadId: THREAD_ID, perPage: false });
    const ask = messages.find(m => m.role === 'user')!;
    await memory.saveMessages({
      messages: [
        {
          ...ask,
          content: {
            ...ask.content,
            providerMetadata: { mastra: { channels: { mock: { author: { userId: 'alice' } } } } },
          },
        },
      ],
    });

    const posts: unknown[] = [];
    const edits: unknown[] = [];
    const instances: AgentChannels[] = [];
    // A fresh AgentChannels, as after a restart: the card is not cached.
    // Each instance has its own adapter, as separate processes would.
    const servers = [mastra];
    // `server`: start the channels on another server instead of this process's agent.
    const startInstance = async ({ server = false }: { server?: boolean } = {}) => {
      const target = server ? startServer() : { agent, mastra };
      if (server) servers.push(target.mastra);
      const adapter = createAdapter(isDM);
      Object.assign(adapter, {
        async postMessage(_threadId: string, message: unknown) {
          posts.push(message);
          return { id: `post-${posts.length}`, threadId: EXTERNAL_THREAD_ID, raw: {} };
        },
        async editMessage(_threadId: string, _messageId: string, message: unknown) {
          edits.push(message);
          return { id: 'approval-card', threadId: EXTERNAL_THREAD_ID, raw: {} };
        },
        async startTyping() {},
      });
      const channels = new AgentChannels({
        adapters: { mock: { adapter, gateway: false, ...(hidden && { toolDisplay: 'hidden' as const }) } },
        state: createState(),
        tools: false,
      });
      target.agent.setChannels(channels);
      await channels.initialize(target.mastra);
      instances.push(channels);
      const click = (actionId: string, userId: string) =>
        adapter.chat!.processAction(
          {
            actionId,
            adapter,
            threadId: EXTERNAL_THREAD_ID,
            messageId: 'approval-card',
            user: { userId, userName: userId, fullName: userId, isBot: false, isMe: false },
            raw: {},
          },
          undefined,
        );
      return { channels, click, agent: target.agent };
    };
    const { channels, click } = await startInstance();
    cleanup = async () => {
      for (const instance of instances) await instance.sdk?.shutdown();
      for (const server of servers) await server.shutdown();
    };
    const runStatus = () => loopStatus(runId);
    // Another instance approves the card through the agent and its run goes on
    // until it waits again or finishes.
    const approveElsewhere = async (toolCallId: string) =>
      untilWaiting(
        runId,
        await agent.approveToolCall({ runId, toolCallId, memory: { thread: THREAD_ID, resource: RESOURCE_ID } }),
      );
    const errorPosts = () => posts.filter(p => JSON.stringify(p).includes('Error'));
    // Card edits that record a decision (the tool result edits the card too).
    const decisionEdits = () => edits.filter(e => /Approved|Denied/.test(JSON.stringify(e)));
    // How each resume this test spied on ended: 'resumed' or the core error id.
    const outcomes = async (...spies: { mock: { results: { value: unknown }[] } }[]) =>
      (await Promise.allSettled(spies.flatMap(spy => spy.mock.results.map(r => r.value)))).map(r =>
        r.status === 'fulfilled' ? 'resumed' : (r.reason as { id?: string }).id,
      );

    return {
      agent,
      available,
      edits,
      channels,
      memory,
      workflows,
      runId,
      refunds,
      decisionEdits,
      click,
      startInstance,
      runStatus,
      approveElsewhere,
      errorPosts,
      outcomes,
    };
  }

  it('lets anyone in the thread approve from an instance that never saw the card, when the store kept no pending entry', async () => {
    const { memory, refunds, click, runStatus, decisionEdits } = await setup({ isDM: false });
    // A store that never updates a saved message keeps the tool call without its pending entry.
    const { messages } = await memory.listMessages({ threadId: THREAD_ID, perPage: false });
    await memory.saveMessages({
      messages: messages
        .filter(m => m.content.metadata?.pendingToolApprovals)
        .map(m => ({ ...m, content: { format: m.content.format, parts: m.content.parts } })),
    });

    // Bob didn't ask for the refund.
    await click(`tool_approve:${TOOL_CALL_ID}`, 'bob');
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());

    expect(refunds).toEqual([10]);
    expect(JSON.stringify(decisionEdits())).toContain('Approved by bob');
  });

  it('approves on another server whose agent never ran the call, once, from anyone', async () => {
    const { refunds, startInstance, runStatus, decisionEdits, errorPosts } = await setup({ isDM: false });
    const other = await startInstance({ server: true });
    const approve = vi.spyOn(other.agent, 'sendToolApproval');

    await other.click(`tool_approve:${TOOL_CALL_ID}`, 'bob');
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());

    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]![0]).toMatchObject({ toolCallId: TOOL_CALL_ID, approved: true });
    expect(refunds).toEqual([10]);
    expect(JSON.stringify(decisionEdits())).toContain('Approved by bob');
    expect(errorPosts()).toEqual([]);
  });

  it('applies one answer when two servers get Approve and Deny at the same time', async () => {
    const { refunds, click, startInstance, runStatus, decisionEdits, errorPosts } = await setup({ isDM: false });
    const other = await startInstance({ server: true });

    await Promise.all([
      click(`tool_approve:${TOOL_CALL_ID}`, 'alice'),
      other.click(`tool_deny:${TOOL_CALL_ID}`, 'bob'),
    ]);
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());

    // One decision lands on the card, and the refund runs only if it was Approve.
    const decisions = decisionEdits().map(edit => (JSON.stringify(edit).includes('Approved') ? 'approved' : 'denied'));
    expect(decisions).toHaveLength(1);
    expect(refunds).toEqual(decisions[0] === 'approved' ? [10] : []);
    expect(errorPosts()).toEqual([]);
  });

  // The card's latest text, as the thread shows it.
  const lastCard = (edits: unknown[]) => JSON.stringify(edits.at(-1));

  it('ends a hidden-mode card on the call that ran, not on a running approval', async () => {
    const { edits, refunds, click, runStatus } = await setup({ hidden: true });

    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());

    expect(refunds).toEqual([10]);
    await vi.waitFor(() => expect(lastCard(edits)).toContain('✓ Approved'));
    expect(lastCard(edits)).not.toContain('⋯');
  });

  it("says an approved call didn't complete when the tool is set to Deny while its card waits", async () => {
    const { available, edits, refunds, click, runStatus } = await setup({ hidden: true });

    available.refund = false;
    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());

    expect(refunds).toEqual([]);
    await vi.waitFor(() => expect(lastCard(edits)).toContain("didn't complete"));
    expect(lastCard(edits)).toContain('✓ Approved');
    expect(lastCard(edits)).not.toContain('⋯');
  });

  it('runs the refund once when the requester clicks Approve twice at the same time', async () => {
    const { agent, refunds, decisionEdits, click, runStatus, errorPosts, outcomes } = await setup();
    const approve = vi.spyOn(agent, 'sendToolApproval');

    await Promise.all([click(`tool_approve:${TOOL_CALL_ID}`, 'alice'), click(`tool_approve:${TOOL_CALL_ID}`, 'alice')]);
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());

    expect(await outcomes(approve)).toEqual(['resumed']);
    expect(decisionEdits()).toHaveLength(1);
    expect(refunds).toEqual([10]);
    expect(errorPosts()).toEqual([]);
  });

  it('runs the refund once when two instances get the Approve click at the same time', async () => {
    const { agent, refunds, click, startInstance, runStatus, errorPosts, outcomes } = await setup();
    const other = await startInstance();
    const approve = vi.spyOn(agent, 'sendToolApproval');

    await Promise.all([
      click(`tool_approve:${TOOL_CALL_ID}`, 'alice'),
      other.click(`tool_approve:${TOOL_CALL_ID}`, 'alice'),
    ]);
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());

    // Both clicks reach core; core lets one resume run and refuses the other.
    const results = await outcomes(approve);
    expect(results).toHaveLength(2);
    expect(results.filter(result => result === 'resumed')).toHaveLength(1);
    expect(refunds).toEqual([10]);
    expect(errorPosts()).toEqual([]);
  });

  it('applies only one answer when the requester clicks Approve and Deny at the same time', async () => {
    const { agent, refunds, decisionEdits, click, runStatus, errorPosts, outcomes } = await setup();
    const approve = vi.spyOn(agent, 'sendToolApproval');

    await Promise.all([click(`tool_approve:${TOOL_CALL_ID}`, 'alice'), click(`tool_deny:${TOOL_CALL_ID}`, 'alice')]);
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());

    // The losing click neither resumes nor edits the card the winner resolved.
    expect(await outcomes(approve)).toEqual(['resumed']);
    expect(decisionEdits()).toHaveLength(1);
    expect(refunds).toEqual(approve.mock.calls[0]![0].approved ? [10] : []);
    expect(errorPosts()).toEqual([]);
  });

  it('stops resuming an approval that another instance already answered', async () => {
    const { agent, runId, refunds, click, runStatus, errorPosts, outcomes } = await setup();

    // Another instance answers the approval and the run finishes.
    const resumed = await agent.approveToolCall({
      runId,
      toolCallId: TOOL_CALL_ID,
      memory: { thread: THREAD_ID, resource: RESOURCE_ID },
    });
    await resumed.consumeStream();
    expect(await runStatus()).toBeUndefined();
    expect(refunds).toEqual([10]);

    const approve = vi.spyOn(agent, 'sendToolApproval');
    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await click(`tool_deny:${TOOL_CALL_ID}`, 'alice');

    // Only the first click reaches core, which finds no run waiting on the call.
    expect(await outcomes(approve)).toEqual(['AGENT_SEND_TOOL_APPROVAL_NO_ACTIVE_THREAD_RUN']);
    expect(refunds).toEqual([10]);
    expect(errorPosts()).toEqual([]);
  });

  it('stops resuming a card this instance posted once another instance answered it', async () => {
    const { agent, channels, runId, refunds, click, startInstance, errorPosts, outcomes } = await setup();
    // This instance posted the card, so it holds the approval in memory.
    const cards = (channels as unknown as { pendingApprovalCards: Map<string, PendingApprovalRecord> })
      .pendingApprovalCards;
    cards.set(TOOL_CALL_ID, {
      messageId: 'approval-card',
      displayName: 'refund',
      argsSummary: '',
      startedAt: Date.now(),
      runId,
      toolName: 'refund',
      args: { amount: 10 },
      requesterId: 'alice',
    });
    // Another instance answers it; the agent now renders through that instance.
    await startInstance();
    await (
      await agent.approveToolCall({
        runId,
        toolCallId: TOOL_CALL_ID,
        memory: { thread: THREAD_ID, resource: RESOURCE_ID },
      })
    ).consumeStream();

    const approve = vi.spyOn(agent, 'sendToolApproval');
    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');

    expect(await outcomes(approve)).toEqual(['AGENT_SEND_STREAM_RESUME_NO_SUSPENDED_THREAD_RUN']);
    expect(refunds).toEqual([10]);
    expect(errorPosts()).toEqual([]);
  });

  // The first card's run/tool target is remembered on this instance, from its
  // history lookup or because it posted the card. Another instance answers the
  // card and the same run then suspends on a second refund. A late click on the
  // first card must not resume the run: a DurableAgent would apply it to the
  // second refund.
  it.each([
    { agentKind: 'Agent', durable: false },
    { agentKind: 'DurableAgent', durable: true },
  ])('ignores a stale card once the run waits on a newer approval ($agentKind)', async ({ durable }) => {
    const {
      agent,
      channels,
      edits,
      runId,
      refunds,
      click,
      startInstance,
      runStatus,
      approveElsewhere,
      errorPosts,
      outcomes,
    } = await setup({ secondApproval: true, durable });
    // This instance posted the first card, so it remembers its run.
    channels['pendingApprovalCards'].set(TOOL_CALL_ID, {
      messageId: 'approval-card',
      displayName: 'refund',
      argsSummary: '',
      startedAt: Date.now(),
      runId,
      toolName: 'refund',
      args: { amount: 10 },
      requesterId: 'alice',
    });
    // Another instance approves the first refund; the run then asks to approve a second one.
    await startInstance();
    await approveElsewhere(TOOL_CALL_ID);
    expect(await runStatus()).toBe('suspended');
    expect(refunds).toEqual([10]);

    const approve = vi.spyOn(agent, 'sendToolApproval');
    const editsBefore = edits.length;
    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await click(`tool_deny:${TOOL_CALL_ID}`, 'alice');
    // A refused click leaves the first card as the answer left it.
    expect(edits).toHaveLength(editsBefore);
    // Core refuses the first stale click, which leaves the second refund waiting;
    // the card is then known answered, so the other clicks don't reach core.
    expect(await outcomes(approve)).toEqual(['AGENT_SEND_STREAM_RESUME_NO_SUSPENDED_THREAD_RUN']);
    expect(refunds).toEqual([10]);
    expect(await runStatus()).toBe('suspended');
    expect(errorPosts()).toEqual([]);

    // The second refund's card still works.
    await click(`tool_approve:${SECOND_TOOL_CALL_ID}`, 'alice');
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());
    expect(await outcomes(approve)).toEqual(['AGENT_SEND_STREAM_RESUME_NO_SUSPENDED_THREAD_RUN', 'resumed']);
    expect(refunds).toEqual([10, 20]);
    expect(errorPosts()).toEqual([]);
  });

  it('keeps the card answerable when core times out waiting for the suspension to persist', async () => {
    const { agent, refunds, click, runStatus } = await setup();
    const approve = vi.spyOn(agent, 'sendToolApproval').mockRejectedValueOnce(
      new MastraError({
        id: 'AGENT_RESUME_TOOL_CALL_NOT_SUSPENDED',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: 'not suspended',
        details: { timedOut: true },
      }),
    );

    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());

    expect(approve).toHaveBeenCalledTimes(2);
    expect(refunds).toEqual([10]);
  });

  // What a DurableAgent reports for a run that already finished or was recovered.
  it.each([
    ['missing cold run', 'AGENT_RESUME_NO_SNAPSHOT_FOUND', {}],
    ['run finished by recovery', 'AGENT_RESUME_RUN_FINISHED', {}],
    ['completed run', 'AGENT_RESUME_RUN_NOT_SUSPENDED', { status: 'success' }],
  ] as const)('stops resuming a durable approval after a %s', async (_case, id, details) => {
    const { agent, click, errorPosts } = await setup();
    const approve = vi.spyOn(agent, 'sendToolApproval').mockRejectedValue(
      new MastraError({
        id,
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: 'cannot resume',
        details,
      }),
    );

    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');

    expect(approve).toHaveBeenCalledTimes(1);
    expect(errorPosts()).toEqual([]);
  });

  it('lets the requester approve again when the resumed run fails before it starts', async () => {
    const { workflows, refunds, click, runStatus } = await setup();
    // One storage failure while the resumed run starts. Core hands the
    // suspension back, after the click has already returned.
    const update = workflows.updateWorkflowState.bind(workflows);
    let failed = false;
    vi.spyOn(workflows, 'updateWorkflowState').mockImplementation(async args => {
      if (!failed && args.opts.status === 'running' && args.opts.expectedStatus === 'pending') {
        failed = true;
        throw new Error('storage unavailable');
      }
      return update(args);
    });

    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await vi.waitFor(async () => expect(await runStatus()).toBe('suspended'));
    expect(failed).toBe(true);
    expect(refunds).toEqual([]);

    await click(`tool_approve:${TOOL_CALL_ID}`, 'alice');
    await vi.waitFor(async () => expect(await runStatus()).toBeUndefined());
    expect(refunds).toEqual([10]);
  });
});

describe('approvalHold: a message while a run waits on an approval', () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  const HOLD_MS = 120_000;

  async function waiting(messages: MastraDBMessage[]) {
    const store = new InMemoryStore({ id: 'approval-hold' });
    const mastra = new Mastra({ storage: store, workers: false, scheduler: { enabled: false }, logger: false });
    const memory = (await store.getStore('memory')) as MemoryStorage;
    await memory.saveThread({
      thread: { id: THREAD_ID, resourceId: RESOURCE_ID, createdAt: when(0), updatedAt: when(0), metadata: {} },
    });
    await memory.saveMessages({ messages });
    const channels = new RecordingChannels({ adapters: { mock: { adapter: createAdapter(false), gateway: false } } });
    cleanup = () => mastra.shutdown();
    const notices: Array<{ user: string; text: string }> = [];
    const chatThread = {
      id: EXTERNAL_THREAD_ID,
      isDM: false,
      mentionUser: (id: string) => `<@${id}>`,
      postEphemeral: async (user: string, message: { markdown: string }) => {
        notices.push({ user, text: message.markdown });
        return { id: 'notice', threadId: EXTERNAL_THREAD_ID, usedFallback: false, raw: {} };
      },
    };
    const write = (sender: string, at: number, { hold = true }: { hold?: boolean } = {}) => {
      vi.setSystemTime(at);
      return (channels as any).answerHeldApproval({
        mastra,
        chatThread,
        platform: 'mock',
        sender,
        holdMs: hold ? HOLD_MS : undefined,
        requestContext: new Map(),
        memory: { thread: THREAD_ID, resource: RESOURCE_ID },
      });
    };
    return { channels, notices, write };
  }

  const asked = when(1).getTime();

  afterEach(() => vi.useRealTimers());

  it('declines the approval when the person who asked writes again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { channels, notices, write } = await waiting([
      user('ask', 0, 'alice'),
      pendingToolCall('approval', 1, 'call-1', 'run-1'),
    ]);

    await write('alice', asked + 1_000);

    expect(channels.decisions).toEqual([{ kind: 'deny', toolCallId: 'call-1', runId: 'run-1' }]);
    expect(notices).toEqual([]);
  });

  it('tells anyone else, privately, who the run waits on, and leaves the approval waiting', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { channels, notices, write } = await waiting([
      user('ask', 0, 'alice'),
      pendingToolCall('approval', 1, 'call-1', 'run-1'),
    ]);

    await write('bob', asked + 1_000);

    expect(channels.decisions).toEqual([]);
    expect(notices).toEqual([{ user: 'bob', text: 'Waiting on <@alice> to answer the refund request.' }]);
  });

  it('knows who asked when their message is stored as a user signal', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { channels, notices, write } = await waiting([
      user('older', 0, 'bob'),
      assistant('answer', 1),
      userSignal('ask', 2, 'alice'),
      pendingToolCall('approval', 3, 'call-1', 'run-1'),
    ]);
    const waitingSince = when(3).getTime();

    await write('bob', waitingSince + 1_000);
    expect(channels.decisions).toEqual([]);
    expect(notices).toEqual([{ user: 'bob', text: 'Waiting on <@alice> to answer the refund request.' }]);

    await write('alice', waitingSince + 2_000);
    expect(channels.decisions).toEqual([{ kind: 'deny', toolCallId: 'call-1', runId: 'run-1' }]);
    expect(notices).toHaveLength(1);
  });

  it.each(storedAsks)('leaves thread history out of who asked when they are stored as %s', async (_label, ask) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { channels, notices, write } = await waiting([
      threadHistory('older-1', 0, 'bob'),
      threadHistory('older-2', 1, 'carol'),
      ask('ask', 2, 'alice'),
      pendingToolCall('approval', 3, 'call-1', 'run-1'),
    ]);
    const waitingSince = when(3).getTime();

    await write('bob', waitingSince + 1_000);
    expect(channels.decisions).toEqual([]);
    expect(notices).toEqual([{ user: 'bob', text: 'Waiting on <@alice> to answer the refund request.' }]);

    await write('alice', waitingSince + 2_000);
    expect(channels.decisions).toEqual([{ kind: 'deny', toolCallId: 'call-1', runId: 'run-1' }]);
  });

  it('declines the approval for anyone once the hold has run out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { channels, notices, write } = await waiting([
      user('ask', 0, 'alice'),
      pendingToolCall('approval', 1, 'call-1', 'run-1'),
    ]);

    await write('bob', asked + HOLD_MS);

    expect(channels.decisions).toEqual([{ kind: 'deny', toolCallId: 'call-1', runId: 'run-1' }]);
    expect(notices).toEqual([]);
  });

  it('times the hold from when this instance posted the card, not when the message was saved', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { channels, notices, write } = await waiting([
      user('ask', 0, 'alice'),
      pendingToolCall('approval', 1, 'call-1', 'run-1'),
    ]);
    // A long generation: the card went out a minute after its message was saved.
    (channels as any).pendingApprovalCards.set('call-1', { startedAt: asked + 60_000 });

    await write('bob', asked + HOLD_MS);

    expect(channels.decisions).toEqual([]);
    expect(notices.map(n => n.user)).toEqual(['bob']);
  });

  it.each([
    ['the person who asked, on a private card', 'alice', true, true, false],
    ['the person who asked, on a requester-only card everyone sees', 'alice', false, false, false],
    ['anyone else, on a private card', 'bob', true, false, true],
    ['anyone else, on a requester-only card everyone sees', 'bob', false, false, true],
  ])(
    'without approvalHold, a message from %s declines it only when the requester may have lost it, and tells anyone else who it waits on',
    async (_label, sender, isPrivate, declines, told) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const { channels, notices, write } = await waiting([
        user('ask', 0, 'alice'),
        pendingToolCall('approval', 1, 'call-1', 'run-1'),
      ]);
      (channels as any).pendingApprovalCards.set('call-1', {
        private: isPrivate,
        requesterOnly: true,
        startedAt: asked,
      });

      await write(sender, asked + 1_000, { hold: false });

      expect(channels.decisions).toEqual(declines ? [{ kind: 'deny', toolCallId: 'call-1', runId: 'run-1' }] : []);
      expect(notices).toEqual(told ? [{ user: 'bob', text: 'Waiting on <@alice> to answer the refund request.' }] : []);
    },
  );

  it('without approvalHold, says nothing to anyone about a card everyone may answer', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { channels, notices, write } = await waiting([
      user('ask', 0, 'alice'),
      pendingToolCall('approval', 1, 'call-1', 'run-1'),
    ]);
    (channels as any).pendingApprovalCards.set('call-1', { private: false, requesterOnly: false, startedAt: asked });

    await write('bob', asked + 1_000, { hold: false });

    expect(channels.decisions).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('does nothing once the approval has been answered', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { channels, notices, write } = await waiting([
      user('ask', 0, 'alice'),
      answeredToolCall('approval', 1, 'call-1'),
      assistant('reply', 2),
    ]);

    await write('alice', asked + HOLD_MS);

    expect(channels.decisions).toEqual([]);
    expect(notices).toEqual([]);
  });
});
