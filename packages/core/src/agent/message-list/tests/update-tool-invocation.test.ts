import { describe, expect, it, vi } from 'vitest';
import type { MastraDBMessage } from '../';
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

  it('should update the newest matching occurrence when a toolCallId is reused (#31609)', () => {
    const messageList = new MessageList();

    // Two finished calls share an id; only the newer one describes the incoming result.
    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'call_0',
          toolName: 'lookup',
          args: { q: 'a' },
          result: { answer: 'result-a' },
        },
      },
      { type: 'step-start' },
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'call_0',
          toolName: 'lookup',
          args: { q: 'b' },
          result: { answer: 'result-b' },
        },
      },
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'call_0',
        toolName: 'lookup',
        args: { q: 'b' },
        result: { answer: 'result-b-final' },
      },
    });

    expect(updated).toBe(true);

    const parts = msg.content.parts as any[];
    // The earlier call keeps its own result...
    expect(parts[0].toolInvocation.state).toBe('result');
    expect(parts[0].toolInvocation.result).toEqual({ answer: 'result-a' });
    // ...and the result lands on the occurrence that describes the same call.
    expect(parts[2].toolInvocation.result).toEqual({ answer: 'result-b-final' });
  });

  it('should fold a background result into the waiting copy, not into a finished call with the same remaining args (#31609)', () => {
    const messageList = new MessageList();

    // The model called the tool in the foreground, then dispatched the same tool in the
    // background on a later step, where the gateway reused `call_0`. The stored copy of
    // the background dispatch keeps the model's `_background` key; the result that closes
    // it arrives with that key stripped.
    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'call_0',
          toolName: 'fetchRecord',
          args: { name: 'comparison' },
          result: { name: 'comparison', amount: 42 },
        },
      },
      { type: 'step-start' },
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'call_0',
          toolName: 'fetchRecord',
          args: { name: 'comparison', _background: { disposition: 'deferred' } },
          result: 'Background task started. Task ID: task-B.',
        },
        providerMetadata: { mastra: { backgroundTask: { taskId: 'task-B', status: 'running' } } },
      },
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation(
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'call_0',
          toolName: 'fetchRecord',
          args: { name: 'comparison' },
          result: { name: 'comparison', amount: 42 },
        },
      },
      { backgroundTasks: { call_0: { taskId: 'task-B' } } },
    );

    expect(updated).toBe(true);

    const parts = msg.content.parts as any[];
    // The finished foreground call keeps its own result...
    expect(parts[0].toolInvocation.state).toBe('result');
    expect(parts[0].toolInvocation.result).toEqual({ name: 'comparison', amount: 42 });
    expect(parts[0].toolInvocation.args).toEqual({ name: 'comparison' });
    // ...and the dispatch still waiting for its outcome receives it, with the stored args intact.
    expect(parts[2].toolInvocation.state).toBe('result');
    expect(parts[2].toolInvocation.result).toEqual({ name: 'comparison', amount: 42 });
    expect(parts[2].toolInvocation.args).toEqual({ name: 'comparison', _background: { disposition: 'deferred' } });
  });

  it('should route a background result to the tagged occurrence, not a newer untagged copy with the same args (#31609)', () => {
    const messageList = new MessageList();

    // Two dispatches reused `call_0` with byte-identical args, so the task id is the
    // only thing that names the occurrence the outcome belongs to. Task A is tagged;
    // the copy after it carries no background metadata at all (a plain tool call, or a
    // dispatch whose task stamp never landed). An untagged copy must not outrank the
    // copy that names the requested task just because it is newer.
    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'call_0',
          toolName: 'fetchRecord',
          args: { name: 'comparison', _background: { disposition: 'deferred' } },
          result: 'Background task started. Task ID: task-A.',
        },
        providerMetadata: { mastra: { backgroundTask: { taskId: 'task-A', status: 'running' } } },
      },
      { type: 'step-start' },
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'call_0',
          toolName: 'fetchRecord',
          args: { name: 'comparison', _background: { disposition: 'deferred' } },
        },
      },
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation(
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'call_0',
          toolName: 'fetchRecord',
          args: { name: 'comparison' },
          result: { name: 'comparison', amount: 42 },
        },
      },
      { backgroundTasks: { call_0: { taskId: 'task-A' } } },
    );

    expect(updated).toBe(true);

    const parts = msg.content.parts as any[];
    // Task A's occurrence receives its result...
    expect(parts[0].toolInvocation.state).toBe('result');
    expect(parts[0].toolInvocation.result).toEqual({ name: 'comparison', amount: 42 });
    // ...and the newer untagged copy is left untouched: still pending, no task stamped onto it.
    expect(parts[2].toolInvocation.state).toBe('call');
    expect(parts[2].providerMetadata?.mastra?.backgroundTask).toBeUndefined();
    expect(parts[2].toolInvocation.result).toBeUndefined();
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

  it('reconciles a provider result delivered under a different id (#31609)', () => {
    const messageList = new MessageList();

    const msg = makeAssistantMessage([
      {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'call',
          toolCallId: 'model-call',
          toolName: 'web_search',
          args: { query: 'test' },
        },
        providerExecuted: true,
      } as any,
    ]);
    messageList.add(msg, 'response');

    const updated = messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: 'provider-result',
        toolName: 'web_search',
        args: {},
        result: { data: 'search' },
      },
    } as any);

    expect(updated).toBe(true);
    const part = msg.content.parts[0] as any;
    expect(part.toolInvocation.state).toBe('result');
    expect(part.toolInvocation.result).toEqual({ data: 'search' });
    // The stored call is reconciled onto the result's id so replay stays consistent.
    expect(part.toolInvocation.toolCallId).toBe('provider-result');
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
});
