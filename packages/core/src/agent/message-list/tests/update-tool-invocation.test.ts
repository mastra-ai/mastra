import { describe, expect, it, vi } from 'vitest';
import type { MastraDBMessage } from '../index';
import { MessageList } from '../index';

function makeAssistantMessage(parts: MastraDBMessage['content']['parts'], id?: string): MastraDBMessage {
  return {
    id: id ?? `msg-${Math.random().toString(36).slice(2)}`,
    role: 'assistant',
    content: { format: 2, parts },
    createdAt: new Date(),
  };
}

describe('MessageList.updateToolInvocation', () => {
  it.each([
    ['suspendedTools', { state: 'result', result: { approved: true } }],
    ['suspendedTools', { state: 'output-error', errorText: 'Plan expired' }],
    ['pendingToolApprovals', { state: 'output-denied', approval: { id: 'plan', approved: false } }],
  ] as const)('clears only the answered call from %s after replaying %o', (key, outcome) => {
    const plan = { toolCallId: 'plan', toolName: 'submit_plan', args: {} };
    const sibling = { toolCallId: 'delegate', toolName: 'review', args: {} };
    const message = makeAssistantMessage([
      { type: 'tool-invocation', toolInvocation: { ...plan, state: 'call' } },
      { type: 'tool-invocation', toolInvocation: { ...sibling, state: 'call' } },
    ]);
    const delegated = { ...sibling, delegatedToolCallId: plan.toolCallId, runId: 'parent' };
    message.content.metadata = {
      [key]: { plan: { ...plan, runId: 'parent' }, delegate: delegated },
      modelId: 'model',
    };

    // Durable mapping reloads the step snapshot from before the tool resumed.
    const snapshot = new MessageList().add(message, 'response').serialize();
    const list = new MessageList().deserialize(snapshot);
    list.updateToolInvocation({ type: 'tool-invocation', toolInvocation: { ...plan, ...outcome } });

    expect(list.drainUnsavedMessages()[0]?.content.metadata).toEqual({
      [key]: { delegate: delegated },
      modelId: 'model',
    });
  });

  it.each(['data-tool-call-suspended', 'data-tool-call-approval'] as const)(
    'marks the answered %s part resumed when the snapshot has no metadata',
    type => {
      const plan = { toolCallId: 'plan', toolName: 'submit_plan', args: {} };
      const sibling = { ...plan, toolCallId: 'other' };
      const message = makeAssistantMessage([
        { type: 'tool-invocation', toolInvocation: { ...plan, state: 'call' } },
        { type, data: plan },
        { type, data: sibling },
      ]);
      const list = new MessageList().add(message, 'response');
      list.updateToolInvocation({
        type: 'tool-invocation',
        toolInvocation: { ...plan, state: 'result', result: 'Done' },
      });

      const parts = list.drainUnsavedMessages()[0]?.content.parts;
      expect(parts?.[1]).toMatchObject({ type, data: { ...plan, resumed: true } });
      expect(parts?.[2]).not.toHaveProperty('data.resumed');
    },
  );

  it.each([
    { kind: 'preliminary result', preliminary: true, task: {} },
    { kind: 'background dispatch', preliminary: false, task: { taskId: 'running' } },
  ])('keeps an open suspension after a $kind', ({ preliminary, task }) => {
    const tool = { toolCallId: 'call', toolName: 'review', args: {} };
    const suspension = { ...tool, ...task };
    const message = makeAssistantMessage([
      { type: 'tool-invocation', toolInvocation: { ...tool, state: 'call' } },
      { type: 'data-tool-call-suspended', data: suspension },
    ]);
    message.content.metadata = { suspendedTools: { call: suspension } };
    const list = new MessageList().add(message, 'response');
    list.updateToolInvocation({
      type: 'tool-invocation',
      preliminary,
      toolInvocation: { ...tool, state: 'result', result: 'Working' },
    });

    const saved = list.drainUnsavedMessages()[0]?.content;
    expect(saved?.metadata?.suspendedTools).toEqual({ call: suspension });
    expect(saved?.parts[1]).toMatchObject({ type: 'data-tool-call-suspended', data: suspension });
    expect(saved?.parts[1]).not.toHaveProperty('data.resumed');
  });

  it('should update a state:call tool invocation to state:result', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'web_search',
          args: { query: 'hello' },
        },
      },
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'web_search',
        args: {},
        result: { content: [{ type: 'text', text: 'search result' }] },
      },
    });

    expect(updated).toBe(true);

    const parts = messageList.get.all.db()[0]?.content?.parts ?? [];
    const part = parts[0] as any;
    expect(part.toolInvocation.state).toBe('result');
    expect(part.toolInvocation.result).toEqual({ content: [{ type: 'text', text: 'search result' }] });
  });

  it('should preserve original args from the call part', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'lookup',
          args: { topic: 'TypeScript history', detail: true },
        },
      },
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'lookup',
        args: {}, // result part may have empty or different args
        result: { details: 'some info' },
      },
    });

    expect(updated).toBe(true);

    const part = messageList.get.all.db()[0]?.content?.parts?.[0] as any;
    expect(part.toolInvocation.args).toEqual({ topic: 'TypeScript history', detail: true });
  });

  it('should update message metadata by toolCallId without changing the tool invocation', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage(
      [
        {
          type: 'tool-invocation',
          toolInvocation: {
            state: 'result',
            toolCallId: 'tc-background',
            toolName: 'research',
            args: { query: 'background task' },
            result: 'Background task started. Task ID: task-1.',
          },
        },
      ],
      'memory-msg',
    );
    msg.content.metadata = {
      backgroundTasks: {
        'tc-existing': {
          taskId: 'task-existing',
        },
        'tc-background': {
          taskId: 'task-1',
          suspendedAt: '2026-06-27T00:05:00.000Z',
        },
      },
    };
    messageList.add(msg, 'memory');
    messageList.drainUnsavedMessages();

    const updated = messageList.updateMessageMetadataByToolCallId('tc-background', {
      backgroundTasks: {
        'tc-background': {
          taskId: 'task-1',
          startedAt: '2026-06-27T00:00:00.000Z',
        },
      },
    });

    expect(updated).toBe(true);

    const part = msg.content.parts[0] as any;
    expect(part.toolInvocation).toEqual({
      state: 'result',
      toolCallId: 'tc-background',
      toolName: 'research',
      args: { query: 'background task' },
      result: 'Background task started. Task ID: task-1.',
    });
    expect(msg.content.metadata).toEqual({
      backgroundTasks: {
        'tc-existing': {
          taskId: 'task-existing',
        },
        'tc-background': {
          taskId: 'task-1',
          suspendedAt: '2026-06-27T00:05:00.000Z',
          startedAt: '2026-06-27T00:00:00.000Z',
        },
      },
    });
    expect(messageList.drainUnsavedMessages()).toEqual([msg]);
  });

  it('should deep-merge background task metadata when updating a tool invocation', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-background',
          toolName: 'research',
          args: { query: 'background task' },
        },
      },
    ]);
    msg.content.metadata = {
      backgroundTasks: {
        'tc-background': {
          taskId: 'task-1',
          startedAt: '2026-06-27T00:00:00.000Z',
          suspendedAt: '2026-06-27T00:05:00.000Z',
        },
      },
    };
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation(
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'tc-background',
          toolName: 'research',
          args: {},
          result: { summary: 'done' },
        },
      },
      {
        backgroundTasks: {
          'tc-background': {
            taskId: 'task-1',
            completedAt: '2026-06-27T00:10:00.000Z',
          },
        },
      },
    );

    expect(updated).toBe(true);
    expect(msg.content.metadata).toEqual({
      backgroundTasks: {
        'tc-background': {
          taskId: 'task-1',
          startedAt: '2026-06-27T00:00:00.000Z',
          suspendedAt: '2026-06-27T00:05:00.000Z',
          completedAt: '2026-06-27T00:10:00.000Z',
        },
      },
    });
  });

  it('should move a memory message to response source for re-saving', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'web_search',
          args: { query: 'hello' },
        },
      },
    ]);

    // Simulate a message loaded from DB (memory source)
    messageList.add(msg, 'memory');

    // Drain to clear the unsaved set (simulates initial load)
    messageList.drainUnsavedMessages();

    // Now the message should NOT be in the unsaved set
    expect(messageList.drainUnsavedMessages()).toHaveLength(0);

    // Update the tool invocation — this should move it to response source
    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'web_search',
        args: {},
        result: { content: 'search results' },
      },
    });

    expect(updated).toBe(true);

    // The message should now be drainable for re-saving
    const unsaved = messageList.drainUnsavedMessages();
    expect(unsaved).toHaveLength(1);
    expect(unsaved[0]?.id).toBe(msg.id);
  });

  it('should re-save a sealed memory message when its tool invocation completes after response-id rotation', () => {
    const messageList = new MessageList();

    const sealedMessage = makeAssistantMessage(
      [
        {
          type: 'data-om-status',
          data: { windows: {} },
        } as any,
        {
          type: 'tool-invocation',
          toolInvocation: {
            state: 'call',
            toolCallId: 'tc-sealed',
            toolName: 'web_search',
            args: { query: 'hello' },
          },
        },
      ],
      'sealed-assistant-id',
    );

    sealedMessage.content.metadata = { mastra: { sealed: true } } as any;

    messageList.add(sealedMessage, 'memory');
    messageList.drainUnsavedMessages();

    const rotatedMessage = makeAssistantMessage(
      [
        {
          type: 'text',
          text: 'post-seal continuation',
        },
      ],
      'rotated-assistant-id',
    );
    messageList.add(rotatedMessage, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-sealed',
        toolName: 'web_search',
        args: {},
        result: { content: 'search results' },
      },
    });

    expect(updated).toBe(true);
    expect((sealedMessage.content.parts[1] as any).toolInvocation.state).toBe('result');
    expect((sealedMessage.content.parts[1] as any).toolInvocation.args).toEqual({ query: 'hello' });

    const unsaved = messageList.drainUnsavedMessages();
    expect(unsaved.map(message => message.id)).toEqual(['sealed-assistant-id', 'rotated-assistant-id']);

    const persistedSealed = unsaved.find(message => message.id === 'sealed-assistant-id');
    expect((persistedSealed?.content.parts[1] as any).toolInvocation.state).toBe('result');

    const allMessages = messageList.get.all.db();
    expect(allMessages.map(message => message.id)).toEqual(['sealed-assistant-id', 'rotated-assistant-id']);
    expect((allMessages[1]?.content.parts[0] as any).text).toBe('post-seal continuation');
  });

  it('should not move a response message (already in response source)', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'web_search',
          args: { query: 'test' },
        },
      },
    ]);

    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'web_search',
        args: {},
        result: 'done',
      },
    });

    expect(updated).toBe(true);

    // Should still be drainable exactly once
    const unsaved = messageList.drainUnsavedMessages();
    expect(unsaved).toHaveLength(1);
  });

  it('should return false and warn when no matching toolCallId exists', () => {
    const warnFn = vi.fn();
    const messageList = new MessageList({ logger: { warn: warnFn } as any });

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'web_search',
          args: {},
        },
      },
    ]);
    messageList.add(msg, 'response');

    const result = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-nonexistent',
        toolName: 'web_search',
        args: {},
        result: 'data',
      },
    });

    expect(result).toBe(false);
    expect(warnFn).toHaveBeenCalledWith(expect.stringContaining('tc-nonexistent'));
  });

  it('should find tool invocation in an earlier message when multiple messages exist', () => {
    const messageList = new MessageList();

    // First assistant message with a tool call
    const msg1 = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-old',
          toolName: 'web_search',
          args: { query: 'old query' },
        },
      },
    ]);
    messageList.add(msg1, 'memory');

    // Second assistant message (current turn)
    const msg2 = makeAssistantMessage([
      {
        type: 'text',
        text: 'Here are the results:',
      },
    ]);
    messageList.add(msg2, 'response');

    // Drain and verify initial state
    messageList.drainUnsavedMessages();

    // Update the old tool call
    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-old',
        toolName: 'web_search',
        args: {},
        result: { content: 'deferred result' },
      },
    });

    expect(updated).toBe(true);

    // msg1 should now be in the unsaved set
    const unsaved = messageList.drainUnsavedMessages();
    expect(unsaved).toHaveLength(1);
    expect(unsaved[0]?.id).toBe(msg1.id);

    // Verify the part was updated
    const part = msg1.content.parts[0] as any;
    expect(part.toolInvocation.state).toBe('result');
    expect(part.toolInvocation.args).toEqual({ query: 'old query' });
    expect(part.toolInvocation.result).toEqual({ content: 'deferred result' });
  });

  it('should update the correct tool invocation when message has multiple parts', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'tc-done',
          toolName: 'execute_command',
          args: { command: 'pwd' },
          result: '/home/user',
        },
      },
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-pending',
          toolName: 'web_search',
          args: { query: 'mastra' },
        },
      },
      {
        type: 'text',
        text: 'Running both tools...',
      },
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-pending',
        toolName: 'web_search',
        args: {},
        result: { searchResults: ['result1'] },
      },
    });

    expect(updated).toBe(true);

    const parts = msg.content.parts;
    // First part should be unchanged
    expect((parts[0] as any).toolInvocation.toolCallId).toBe('tc-done');
    expect((parts[0] as any).toolInvocation.state).toBe('result');
    // Second part should be updated
    expect((parts[1] as any).toolInvocation.toolCallId).toBe('tc-pending');
    expect((parts[1] as any).toolInvocation.state).toBe('result');
    expect((parts[1] as any).toolInvocation.args).toEqual({ query: 'mastra' });
    expect((parts[1] as any).toolInvocation.result).toEqual({ searchResults: ['result1'] });
    // Third part should be unchanged
    expect((parts[2] as any).type).toBe('text');
  });

  it('should skip user-role messages when searching', () => {
    const messageList = new MessageList();

    // Add a user message that happens to have tool-invocation-like content
    messageList.add(
      {
        id: 'user-msg',
        role: 'user',
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                state: 'call',
                toolCallId: 'tc-1',
                toolName: 'some_tool',
                args: {},
              },
            },
          ],
        },
        createdAt: new Date(),
      },
      'input',
    );

    const result = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'some_tool',
        args: {},
        result: 'data',
      },
    });

    expect(result).toBe(false);
  });

  it('should preserve providerMetadata from the input part', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'web_search',
          args: { query: 'test' },
        },
        providerExecuted: true,
      } as any,
    ]);
    messageList.add(msg, 'response');

    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'web_search',
        args: {},
        result: { data: 'search' },
      },
      providerMetadata: { mastra: { modelOutput: true } },
    } as any);

    const part = msg.content.parts[0] as any;
    expect(part.providerMetadata).toEqual({ mastra: { modelOutput: true } });
  });

  it('should preserve providerExecuted from original call when result does not include it', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'web_search',
          args: { query: 'test' },
        },
        providerExecuted: true,
      } as any,
    ]);
    messageList.add(msg, 'response');

    // Result does NOT include providerExecuted
    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'web_search',
        args: {},
        result: { data: 'search' },
      },
    });

    const part = msg.content.parts[0] as any;
    expect(part.toolInvocation.state).toBe('result');
    expect(part.providerExecuted).toBe(true);
  });

  it('should preserve the tool title from the original call when the result does not include it', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'web_search',
          args: { query: 'test' },
        },
        title: 'Web Search',
      },
    ]);
    messageList.add(msg, 'response');

    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'web_search',
        args: {},
        result: { data: 'search' },
      },
    });

    expect(msg.content.parts[0]).toMatchObject({ title: 'Web Search', toolInvocation: { state: 'result' } });
  });

  it('should preserve providerMetadata from original call when result does not include it', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'web_search',
          args: { query: 'test' },
        },
        providerMetadata: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      } as any,
    ]);
    messageList.add(msg, 'response');

    // Result does NOT include providerMetadata
    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'web_search',
        args: {},
        result: { data: 'search' },
      },
    });

    const part = msg.content.parts[0] as any;
    expect(part.toolInvocation.state).toBe('result');
    expect(part.providerMetadata).toEqual({ anthropic: { cacheControl: { type: 'ephemeral' } } });
  });

  it('should allow result to override providerExecuted from original call', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'web_search',
          args: { query: 'test' },
        },
        providerExecuted: true,
      } as any,
    ]);
    messageList.add(msg, 'response');

    // Result explicitly sets providerExecuted to false
    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'web_search',
        args: {},
        result: { data: 'search' },
      },
      providerExecuted: false,
    } as any);

    const part = msg.content.parts[0] as any;
    expect(part.providerExecuted).toBe(false);
  });

  it('should merge providerMetadata from original call and result', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'web_search',
          args: { query: 'test' },
        },
        providerMetadata: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      } as any,
    ]);
    messageList.add(msg, 'response');

    // Result provides different providerMetadata
    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'web_search',
        args: {},
        result: { data: 'search' },
      },
      providerMetadata: { mastra: { modelOutput: true } },
    } as any);

    const part = msg.content.parts[0] as any;
    expect(part.providerMetadata).toEqual({
      anthropic: { cacheControl: { type: 'ephemeral' } },
      mastra: { modelOutput: true },
    });
  });

  it('should preserve both call and result itemIds when a Responses provider assigns each side its own id (same toolCallId)', () => {
    const messageList = new MessageList();

    // OpenAI hosted tool_search (Responses API): the call part carries the call
    // item id (tsc_…) and the result carries the output item id (tso_…). Replay
    // needs both — keeping only one id makes the next request reference the same
    // item twice ("Duplicate item found").
    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tc-1',
          toolName: 'tool_search',
          args: { queries: ['cache'] },
        },
        providerExecuted: true,
        providerMetadata: { openai: { itemId: 'tsc_1' } },
      } as any,
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'tool_search',
        args: {},
        result: { tools: ['get_block'] },
      },
      providerExecuted: true,
      providerMetadata: { openai: { itemId: 'tso_1' } },
    } as any);

    expect(updated).toBe(true);
    const part = msg.content.parts[0] as any;
    expect(part.providerMetadata).toEqual({ openai: { itemId: 'tsc_1', resultItemId: 'tso_1' } });
  });

  it('should preserve both call and result itemIds when the result also has a different toolCallId (toolName fallback)', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'tsc_1',
          toolName: 'tool_search',
          args: { queries: ['cache'] },
        },
        providerExecuted: true,
        providerMetadata: { openai: { itemId: 'tsc_1' } },
      } as any,
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tso_1',
        toolName: 'tool_search',
        args: {},
        result: { tools: ['get_block'] },
      },
      providerExecuted: true,
      providerMetadata: { openai: { itemId: 'tso_1' } },
    } as any);

    expect(updated).toBe(true);
    const part = msg.content.parts[0] as any;
    // The toolCallId reconciliation is unchanged; only the metadata keeps both ids.
    expect(part.toolInvocation.toolCallId).toBe('tso_1');
    expect(part.providerMetadata).toEqual({ openai: { itemId: 'tsc_1', resultItemId: 'tso_1' } });
  });

  it('should not record a resultItemId when call and result share the same itemId', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'call', toolCallId: 'ws-1', toolName: 'web_search_call', args: { query: 'news' } },
        providerExecuted: true,
        providerMetadata: { openai: { itemId: 'ws_1' } },
      } as any,
    ]);
    messageList.add(msg, 'response');

    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'ws-1',
        toolName: 'web_search_call',
        args: {},
        result: { status: 'completed' },
      },
      providerExecuted: true,
      providerMetadata: { openai: { itemId: 'ws_1' } },
    } as any);

    const part = msg.content.parts[0] as any;
    expect(part.providerMetadata).toEqual({ openai: { itemId: 'ws_1' } });
  });

  it('should let the incoming part replace a single key inside an existing namespace', () => {
    const messageList = new MessageList();

    // A background-task dispatch stores a placeholder modelOutput alongside
    // another key in the same namespace.
    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'tc-1',
          toolName: 'agent-sub',
          args: { query: 'test' },
          result: 'Background task started. Task ID: t-1 is running in the background.',
        },
        providerMetadata: {
          mastra: {
            modelOutput: { type: 'text', value: 'Background task started. Task ID: t-1' },
            dispatchedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      } as any,
    ]);
    messageList.add(msg, 'response');

    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'agent-sub',
        args: {},
        result: { text: 'The answer is ZEBRA-7742-QUOKKA.' },
      },
      providerMetadata: { mastra: { modelOutput: { type: 'text', value: 'The answer is ZEBRA-7742-QUOKKA.' } } },
    } as any);

    const part = msg.content.parts[0] as any;
    // The key the caller set is replaced...
    expect(part.providerMetadata.mastra.modelOutput).toEqual({
      type: 'text',
      value: 'The answer is ZEBRA-7742-QUOKKA.',
    });
    // ...and untouched siblings in the same namespace survive.
    expect(part.providerMetadata.mastra.dispatchedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('should replace a namespace wholesale when the stored value is not a plain object', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'call', toolCallId: 'tc-1', toolName: 'web_search', args: {} },
        providerMetadata: { mastra: 'not-an-object' },
      } as any,
    ]);
    messageList.add(msg, 'response');

    messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-1',
        toolName: 'web_search',
        args: {},
        result: { data: 'search' },
      },
      providerMetadata: { mastra: { modelOutput: true } },
    } as any);

    const part = msg.content.parts[0] as any;
    expect(part.providerMetadata.mastra).toEqual({ modelOutput: true });
  });

  it('should match a provider-executed call by toolName when the result toolCallId differs', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'call-id-from-provider',
          toolName: 'file_search',
          args: { query: 'spec' },
        },
        providerExecuted: true,
      } as any,
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'result-id-from-provider',
        toolName: 'file_search',
        args: {},
        result: { documents: ['doc1'] },
      },
      providerExecuted: true,
    } as any);

    expect(updated).toBe(true);
    const part = messageList.get.all.db()[0]?.content?.parts?.[0] as any;
    expect(part.toolInvocation.state).toBe('result');
    expect(part.toolInvocation.args).toEqual({ query: 'spec' });
    expect(part.toolInvocation.result).toEqual({ documents: ['doc1'] });
    // The stored id is reconciled to the result's id for consistent replay.
    expect(part.toolInvocation.toolCallId).toBe('result-id-from-provider');
  });

  it('should NOT use the toolName fallback for a non-provider-executed (client) tool', () => {
    const warnFn = vi.fn();
    const messageList = new MessageList({ logger: { warn: warnFn } as any });

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'call', toolCallId: 'tc-client', toolName: 'get_weather', args: { city: 'SF' } },
      },
    ]);
    messageList.add(msg, 'response');

    const result = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'tc-mismatch',
        toolName: 'get_weather',
        args: {},
        result: { temp: 70 },
      },
    });

    expect(result).toBe(false);
    expect(warnFn).toHaveBeenCalledWith(expect.stringContaining('tc-mismatch'));
    // The client call part is left untouched (no fallback merge).
    const part = messageList.get.all.db()[0]?.content?.parts?.[0] as any;
    expect(part.toolInvocation.state).toBe('call');
    expect(part.toolInvocation.toolCallId).toBe('tc-client');
  });

  it('should only fall back for provider-executed calls, leaving a pending client call of the same name untouched', () => {
    const messageList = new MessageList();

    // A pending client tool call and a pending provider-executed call share a toolName.
    // The provider result (with a mismatched id) must reconcile against the
    // provider-executed part only, never the client one.
    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'call', toolCallId: 'client-call', toolName: 'search', args: { who: 'client' } },
      },
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'call', toolCallId: 'provider-call', toolName: 'search', args: { who: 'provider' } },
        providerExecuted: true,
      } as any,
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'mismatched-result-id',
        toolName: 'search',
        args: {},
        result: { ok: true },
      },
      providerExecuted: true,
    } as any);

    expect(updated).toBe(true);
    const parts = messageList.get.all.db()[0]?.content?.parts ?? [];
    const clientPart = parts.find((p: any) => p.toolInvocation?.args?.who === 'client') as any;
    const providerPart = parts.find((p: any) => p.toolInvocation?.toolCallId === 'mismatched-result-id') as any;
    // Client call is untouched (still pending, original id).
    expect(clientPart.toolInvocation.state).toBe('call');
    expect(clientPart.toolInvocation.toolCallId).toBe('client-call');
    // Provider call received the result and its id was reconciled.
    expect(providerPart.toolInvocation.state).toBe('result');
    expect(providerPart.toolInvocation.args).toEqual({ who: 'provider' });
  });

  it('should keep the legacy toolInvocations array in sync when the toolCallId is reconciled', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'provider-call',
          toolName: 'file_search',
          args: { query: 'spec' },
        },
        providerExecuted: true,
      } as any,
    ]);
    // Legacy AIV4 array, keyed by the original id the part had before reconciliation.
    (msg.content as any).toolInvocations = [
      { state: 'call', toolCallId: 'provider-call', toolName: 'file_search', args: { query: 'spec' } },
    ];
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'result-id',
        toolName: 'file_search',
        args: {},
        result: { documents: ['doc1'] },
      },
      providerExecuted: true,
    } as any);

    expect(updated).toBe(true);
    const content = messageList.get.all.db()[0]?.content as any;
    // The legacy array entry is resynced: reconciled id, result state, preserved args.
    const legacy = content.toolInvocations?.[0];
    expect(legacy.toolCallId).toBe('result-id');
    expect(legacy.state).toBe('result');
    expect(legacy.args).toEqual({ query: 'spec' });
    expect(legacy.result).toEqual({ documents: ['doc1'] });
  });

  it('should not rename an older pending Anthropic hosted call when a newer srvtoolu result arrives', () => {
    const messageList = new MessageList({ threadId: 't', resourceId: 'r' });

    // Earlier turn: signed thinking next to a hosted web_search that never got its result.
    messageList.add(
      {
        id: 'a1',
        role: 'assistant',
        createdAt: new Date(0),
        content: {
          format: 2,
          parts: [
            {
              type: 'reasoning',
              reasoning: '',
              details: [{ type: 'text', text: 'thinking', signature: 'sig-A' }],
            },
            {
              type: 'tool-invocation',
              providerExecuted: true,
              toolInvocation: {
                state: 'call',
                toolCallId: 'srvtoolu_OLD',
                toolName: 'web_search',
                args: { query: 'old' },
              },
            },
          ],
        },
      } as any,
      'memory',
    );

    // New hosted result arrives before its own call part is in the list.
    const merged = messageList.updateToolInvocation({
      type: 'tool-invocation',
      providerExecuted: true,
      toolInvocation: {
        state: 'result',
        toolCallId: 'srvtoolu_NEW',
        toolName: 'web_search',
        args: { query: 'new' },
        result: [],
      },
    } as any);

    expect(merged).toBe(false);
    const older = messageList.get.all.db().find(m => m.id === 'a1');
    const reasoning = older?.content?.parts?.[0] as any;
    const call = older?.content?.parts?.[1] as any;
    expect(reasoning.details).toEqual([{ type: 'text', text: 'thinking', signature: 'sig-A' }]);
    expect(call.toolInvocation.toolCallId).toBe('srvtoolu_OLD');
    expect(call.toolInvocation.toolName).toBe('web_search');
    expect(call.toolInvocation.state).toBe('call');
    expect(call.toolInvocation.args).toEqual({ query: 'old' });
  });

  it('should still merge an Anthropic hosted result when the toolCallId matches', () => {
    const messageList = new MessageList();
    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        providerExecuted: true,
        toolInvocation: {
          state: 'call',
          toolCallId: 'srvtoolu_SAME',
          toolName: 'web_search',
          args: { query: 'same' },
        },
      } as any,
    ]);
    messageList.add(msg, 'response');

    const merged = messageList.updateToolInvocation({
      type: 'tool-invocation',
      providerExecuted: true,
      toolInvocation: {
        state: 'result',
        toolCallId: 'srvtoolu_SAME',
        toolName: 'web_search',
        args: {},
        result: [{ type: 'text', text: 'found' }],
      },
    } as any);

    expect(merged).toBe(true);
    const part = messageList.get.all.db()[0]?.content?.parts?.[0] as any;
    expect(part.toolInvocation.toolCallId).toBe('srvtoolu_SAME');
    expect(part.toolInvocation.toolName).toBe('web_search');
    expect(part.toolInvocation.state).toBe('result');
    expect(part.toolInvocation.args).toEqual({ query: 'same' });
  });

  it('should not retarget a pending srvtoolu call when a same-name result has a different id', () => {
    const messageList = new MessageList();
    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        providerExecuted: true,
        toolInvocation: { state: 'call', toolCallId: 'srvtoolu_OLD', toolName: 'web_search', args: { query: 'old' } },
      } as any,
      {
        type: 'tool-invocation',
        providerExecuted: true,
        toolInvocation: {
          state: 'call',
          toolCallId: 'google-call',
          toolName: 'web_search',
          args: { query: 'google' },
        },
      } as any,
    ]);
    messageList.add(msg, 'response');

    const merged = messageList.updateToolInvocation({
      type: 'tool-invocation',
      providerExecuted: true,
      toolInvocation: {
        state: 'result',
        toolCallId: 'google-result',
        toolName: 'web_search',
        args: {},
        result: { ok: true },
      },
    } as any);

    expect(merged).toBe(true);
    const parts = messageList.get.all.db()[0]?.content?.parts ?? [];
    const hosted = parts.find((p: any) => p.toolInvocation?.toolCallId === 'srvtoolu_OLD') as any;
    const google = parts.find((p: any) => p.toolInvocation?.args?.query === 'google') as any;
    expect(hosted.toolInvocation.state).toBe('call');
    expect(hosted.toolInvocation.toolName).toBe('web_search');
    expect(google.toolInvocation.state).toBe('result');
    expect(google.toolInvocation.toolCallId).toBe('google-result');
  });

  it('should still match a provider-executed call that lacks a toolName when the result also lacks one', () => {
    const messageList = new MessageList();
    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        providerExecuted: true,
        toolInvocation: { state: 'call', toolCallId: 'call-without-name', args: { query: 'spec' } },
      } as any,
    ]);
    messageList.add(msg, 'response');

    const merged = messageList.updateToolInvocation({
      type: 'tool-invocation',
      providerExecuted: true,
      toolInvocation: { state: 'result', toolCallId: 'result-without-name', args: {}, result: { ok: true } },
    } as any);

    expect(merged).toBe(true);
    const part = messageList.get.all.db()[0]?.content?.parts?.[0] as any;
    expect(part.toolInvocation.toolCallId).toBe('result-without-name');
    expect(part.toolInvocation.state).toBe('result');
    expect(part.toolInvocation.args).toEqual({ query: 'spec' });
    expect(part.toolInvocation.toolName).toBeUndefined();
  });
  describe('background task results with a reused tool-call id', () => {
    const tool = { toolCallId: 'call_research', toolName: 'research', args: {} };
    const placeholder = (taskId: string, text: string) =>
      makeAssistantMessage([
        {
          type: 'tool-invocation',
          toolInvocation: { ...tool, state: 'result', result: text },
          providerMetadata: { mastra: { backgroundTask: { taskId, status: 'running' } } },
        },
      ]);
    const resultFor = (taskId: string, result: unknown) => ({
      type: 'tool-invocation' as const,
      toolInvocation: { ...tool, state: 'result' as const, result },
      providerMetadata: { mastra: { backgroundTask: { taskId, status: 'completed' } } },
    });
    const resultOf = (list: MessageList, i: number) =>
      (list.get.all.db()[i]?.content.parts[0] as any).toolInvocation.result;

    it("writes an older task's result to its own placeholder, not a newer call with the same id", () => {
      const list = new MessageList()
        .add(placeholder('task-1', 'Background task started'), 'memory')
        .add(placeholder('task-2', 'Background task started'), 'memory');

      expect(list.updateToolInvocation(resultFor('task-1', { turn: 1 }))).toBe(true);

      expect(resultOf(list, 0)).toEqual({ turn: 1 });
      expect(resultOf(list, 1)).toBe('Background task started');
    });

    it('does not write a task result onto a different task when its own placeholder is gone', () => {
      const list = new MessageList().add(placeholder('task-2', 'Background task started'), 'memory');

      expect(list.updateToolInvocation(resultFor('task-1', { turn: 1 }))).toBe(false);
      expect(resultOf(list, 0)).toBe('Background task started');
    });

    it('does not write a task result onto a settled call with the same id that has no task', () => {
      const list = new MessageList().add(
        makeAssistantMessage([
          { type: 'tool-invocation', toolInvocation: { ...tool, state: 'result', result: 'inline' } },
        ]),
        'memory',
      );

      expect(list.updateToolInvocation(resultFor('task-1', { turn: 1 }))).toBe(false);
      expect(resultOf(list, 0)).toBe('inline');
    });

    it('settles its own call that has not recorded a placeholder yet', () => {
      const list = new MessageList().add(
        makeAssistantMessage([{ type: 'tool-invocation', toolInvocation: { ...tool, state: 'call' } }]),
        'memory',
      );

      expect(list.updateToolInvocation(resultFor('task-1', { turn: 1 }))).toBe(true);
      expect(resultOf(list, 0)).toEqual({ turn: 1 });
    });
  });
});
