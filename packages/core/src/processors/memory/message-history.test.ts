import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MastraDBMessage } from '../../agent';
import { MessageList } from '../../agent';
import { createSignal } from '../../agent/signals';
import { onThreadMessagesSaved } from '../../agent/thread-saves';
import { recordTerminalErrorMessage } from '../../loop/shared/record-terminal-error-message';
import { MemoryRunState } from '../../memory';
import type { MemoryRuntimeContext } from '../../memory';
import { MASTRA_CONTINUATION_TOOL_CALL_IDS_KEY, RequestContext } from '../../request-context';
import { MemoryStorage } from '../../storage';
import type { StorageListThreadsInput, StorageListThreadsOutput } from '../../storage/types';

import { MessageHistory } from './message-history.js';

// Helper to create RequestContext with memory context
function createRuntimeContextWithMemory(threadId: string, resourceId?: string): RequestContext {
  const requestContext = new RequestContext();
  const memoryContext: MemoryRuntimeContext = {
    thread: { id: threadId },
    resourceId,
  };
  requestContext.set('MastraMemory', memoryContext);
  return requestContext;
}

// Mock storage implementation
class MockStorage extends MemoryStorage {
  private messages: MastraDBMessage[] = [];

  async listMessages(params: any): Promise<any> {
    const { threadId, perPage = false, page = 1, orderBy } = params;
    const threadMessages = this.messages.filter(m => m.threadId === threadId);

    // Sort by createdAt if orderBy is specified
    let sortedMessages = threadMessages;
    if (orderBy?.field === 'createdAt') {
      sortedMessages = [...threadMessages].sort((a, b) => {
        const aTime = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(a.createdAt).getTime();
        const bTime = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(b.createdAt).getTime();
        return orderBy.direction === 'DESC' ? bTime - aTime : aTime - bTime;
      });
    }

    let resultMessages = sortedMessages;
    if (typeof perPage === 'number' && perPage > 0) {
      resultMessages = sortedMessages.slice(0, perPage);
    }

    return {
      messages: resultMessages,
      total: threadMessages.length,
      page,
      perPage,
      hasMore: false,
    };
  }

  async listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }> {
    return { messages: this.messages.filter(m => m.id && messageIds.includes(m.id)) };
  }

  setMessages(messages: MastraDBMessage[]) {
    this.messages = messages;
  }

  // Implement other required abstract methods with stubs
  async getThreadById(_args: { threadId: string }) {
    return null;
  }
  async saveThread(args: any) {
    return args.thread || args;
  }
  async updateThread(args: { id: string; title: string; metadata: Record<string, unknown> }) {
    return {
      id: args.id,
      resourceId: 'resource-1',
      title: args.title,
      metadata: args.metadata,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }
  async deleteThread(_args: { threadId: string }) {}
  async saveMessages(args: { messages: MastraDBMessage[] }) {
    return { messages: args.messages };
  }
  async updateMessages(args: any) {
    return args.messages || [];
  }
  async listThreads(args: StorageListThreadsInput): Promise<StorageListThreadsOutput> {
    return {
      threads: [],
      total: 0,
      page: args.page ?? 0,
      perPage: args.perPage ?? 100,
      hasMore: false,
    };
  }
}

describe('MessageHistory', () => {
  let mockStorage: MockStorage;
  let processor: MessageHistory;
  const mockAbort = vi.fn(() => {
    throw new Error('Aborted');
  }) as any;

  beforeEach(() => {
    mockStorage = new MockStorage();
    vi.clearAllMocks();
  });

  describe('processInput', () => {
    it('should fetch last N messages from storage', async () => {
      const historicalMessages: MastraDBMessage[] = [
        {
          id: 'msg-1',
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'Hello' }] },
          threadId: 'thread-1',
          createdAt: new Date(Date.now() - 3000), // 3 seconds ago
        },
        {
          id: 'msg-2',
          role: 'assistant',
          content: { format: 2, parts: [{ type: 'text', text: 'Hi there!' }] },
          threadId: 'thread-1',
          createdAt: new Date(Date.now() - 2000), // 2 seconds ago
        },
        {
          id: 'msg-3',
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'How are you?' }] },
          threadId: 'thread-1',
          createdAt: new Date(Date.now() - 1000), // 1 second ago
        },
      ];

      mockStorage.setMessages(historicalMessages);

      processor = new MessageHistory({
        storage: mockStorage,
        lastMessages: 2,
      });

      const newMessages: MastraDBMessage[] = [
        {
          id: 'msg-4',
          role: 'user',
          content: { format: 2, content: 'New message', parts: [{ type: 'text', text: 'New message' }] },
          threadId: 'thread-1',
          createdAt: new Date(),
        },
      ];

      const requestContext = createRuntimeContextWithMemory('thread-1');
      const messageList = new MessageList();
      messageList.add(newMessages, 'input');

      const result = await processor.processInput({
        messages: newMessages,
        messageList,
        abort: mockAbort,
        requestContext,
      });

      // Should have last 2 historical messages + 1 new message
      const resultMessages = result instanceof MessageList ? result.get.all.db() : result;
      expect(resultMessages).toHaveLength(3);
      expect(resultMessages[0].id).toBe('msg-2');
      expect(resultMessages[1].id).toBe('msg-3');
      expect(resultMessages[2].id).toBe('msg-4');
    });

    it('reuses the same history read within a memory run', async () => {
      mockStorage.setMessages([
        {
          id: 'stored-message',
          role: 'assistant',
          content: { format: 2, parts: [{ type: 'text', text: 'Stored response' }] },
          threadId: 'thread-1',
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      ]);
      const listMessages = vi.spyOn(mockStorage, 'listMessages');
      const runState = new MemoryRunState({
        memory: {},
        threadId: 'thread-1',
        resourceId: 'resource-1',
      });
      const requestContext = new RequestContext();
      requestContext.set('MastraMemory', {
        thread: { id: 'thread-1' },
        resourceId: 'resource-1',
        runState: () => runState,
      });
      processor = new MessageHistory({ storage: mockStorage, lastMessages: 10 });

      for (const id of ['input-1', 'input-2']) {
        const message: MastraDBMessage = {
          id,
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: id }] },
          threadId: 'thread-1',
          createdAt: new Date(),
        };
        const messageList = new MessageList();
        messageList.add(message, 'input');
        await processor.processInput({
          messages: [message],
          messageList,
          abort: mockAbort,
          requestContext,
        });
      }

      expect(listMessages).toHaveBeenCalledTimes(1);
    });

    it('loads continuation tool-call messages that fall outside the history window', async () => {
      const toolMessage: MastraDBMessage = {
        id: 'tool-msg',
        role: 'assistant',
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: { state: 'result', toolCallId: 'call_1', toolName: 'slowAdd', args: {}, result: 3 },
            },
          ],
        },
        threadId: 'thread-1',
        createdAt: new Date(Date.now() - 10_000),
      };
      const later: MastraDBMessage[] = [1, 2, 3].map(i => ({
        id: `later-${i}`,
        role: 'user',
        content: { format: 2, parts: [{ type: 'text', text: `later ${i}` }] },
        threadId: 'thread-1',
        createdAt: new Date(Date.now() - 5_000 + i),
      }));
      mockStorage.setMessages([toolMessage, ...later]);
      processor = new MessageHistory({ storage: mockStorage, lastMessages: 2 });

      const load = async (ids?: string[]) => {
        const requestContext = createRuntimeContextWithMemory('thread-1');
        if (ids) requestContext.set(MASTRA_CONTINUATION_TOOL_CALL_IDS_KEY, ids);
        const messageList = new MessageList();
        await processor.processInput({ messages: [], messageList, abort: mockAbort, requestContext });
        return messageList.get.all.db().map(m => m.id);
      };

      expect(await load()).toEqual(['later-2', 'later-3']);
      expect(await load(['call_1'])).toEqual(['tool-msg', 'later-2', 'later-3']);
      expect(await load(['call_unknown'])).toEqual(['later-2', 'later-3']);

      // With a token budget the pinned message wins over the oldest unpinned history,
      // and is skipped when it cannot fit at all.
      const tokenProcessor = (toolTokens: number) =>
        new MessageHistory({
          storage: mockStorage,
          lastMessages: 2,
          tokenLimit: { maxTokens: 7, atMaxRemoveTokens: 1 },
          tokenCounter: { countMessage: (m: MastraDBMessage) => (m.id === 'tool-msg' ? toolTokens : 1) },
        });
      processor = tokenProcessor(5);
      expect(await load(['call_1'])).toEqual(['tool-msg', 'later-3']);
      processor = tokenProcessor(7);
      expect(await load(['call_1'])).toEqual(['later-2', 'later-3']);
    });

    it('should merge historical messages with new messages', async () => {
      const historicalMessages: MastraDBMessage[] = [
        {
          id: 'msg-1',
          role: 'user',
          content: { format: 2, content: 'Historical', parts: [{ type: 'text', text: 'Historical' }] },
          threadId: 'thread-1',
          createdAt: new Date(Date.now() - 10000), // 10 seconds ago
        },
      ];

      mockStorage.setMessages(historicalMessages);

      processor = new MessageHistory({
        storage: mockStorage,
      });

      const newMessages: MastraDBMessage[] = [
        {
          id: 'msg-2',
          role: 'user',
          content: { format: 2, content: 'New', parts: [{ type: 'text', text: 'New' }] },
          threadId: 'thread-1',
          createdAt: new Date(), // now
        },
      ];

      const messageList = new MessageList();
      messageList.add(newMessages, 'input');

      const result = await processor.processInput({
        messages: newMessages,
        messageList,
        abort: mockAbort,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const resultMessages = result instanceof MessageList ? result.get.all.db() : result;
      expect(resultMessages).toHaveLength(2);
      expect(resultMessages[0].content.content).toBe('Historical');
      expect(resultMessages[1].content.content).toBe('New');
    });

    it('should avoid duplicate message IDs', async () => {
      const baseTime = Date.now();
      const historicalMessages: MastraDBMessage[] = [
        {
          id: 'msg-1',
          role: 'user',
          content: { format: 2, content: 'Message 1', parts: [{ type: 'text', text: 'Message 1' }] },
          threadId: 'thread-1',
          createdAt: new Date(baseTime - 3000), // 3 seconds ago
        },
        {
          id: 'msg-2',
          role: 'assistant',
          content: { format: 2, content: 'Message 2', parts: [{ type: 'text', text: 'Message 2' }] },
          threadId: 'thread-1',
          createdAt: new Date(baseTime - 2000), // 2 seconds ago
        },
      ];

      mockStorage.setMessages(historicalMessages);

      processor = new MessageHistory({
        storage: mockStorage,
      });

      const newMessages: MastraDBMessage[] = [
        {
          id: 'msg-2', // Duplicate ID
          role: 'assistant',
          content: { format: 2, content: 'Message 2 (new)', parts: [{ type: 'text', text: 'Message 2 (new)' }] },
          threadId: 'thread-1',
          createdAt: new Date(baseTime - 1000), // 1 second ago
        },
        {
          id: 'msg-3',
          role: 'user',
          content: { format: 2, content: 'Message 3', parts: [{ type: 'text', text: 'Message 3' }] },
          threadId: 'thread-1',
          createdAt: new Date(baseTime), // now
        },
      ];

      const messageList = new MessageList();
      messageList.add(newMessages, 'input');

      const result = await processor.processInput({
        messages: newMessages,
        messageList,
        abort: mockAbort,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const resultMessages = result instanceof MessageList ? result.get.all.db() : result;
      // msg-1 from history, msg-2 once (stored copy is the base), msg-3 from new
      expect(resultMessages).toHaveLength(3);
      expect(resultMessages[0].id).toBe('msg-1');
      expect(resultMessages[1].id).toBe('msg-2');
      // An input copy of a stored assistant message only fills in pending tool calls; its text
      // doesn't replace or add to the stored text.
      expect(resultMessages[1].content.content).toBe('Message 2');
      expect(resultMessages[1].content.parts).toEqual([{ type: 'text', text: 'Message 2' }]);
      expect(resultMessages[2].id).toBe('msg-3');
    });

    it('should handle empty storage', async () => {
      processor = new MessageHistory({
        storage: mockStorage,
      });

      const newMessages: MastraDBMessage[] = [
        {
          id: 'msg-1',
          role: 'user',
          content: { format: 2, content: 'New', parts: [{ type: 'text', text: 'New' }] },
          threadId: 'thread-1',
          createdAt: new Date(),
        },
      ];

      const messageList = new MessageList();
      messageList.add(newMessages, 'input');

      const result = await processor.processInput({
        messages: newMessages,
        messageList,
        abort: mockAbort,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const resultMessages = result instanceof MessageList ? result.get.all.db() : result;
      expect(resultMessages).toHaveLength(1);
      expect(resultMessages[0].id).toBe('msg-1');
    });

    it('should propagate storage errors', async () => {
      const errorStorage = new MockStorage();
      errorStorage.listMessages = vi.fn().mockRejectedValue(new Error('Storage error'));

      processor = new MessageHistory({
        storage: errorStorage,
      });

      const newMessages: MastraDBMessage[] = [
        {
          id: 'msg-1',
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'New' }] },
          threadId: 'thread-1',
          createdAt: new Date(),
        },
      ];

      const messageList = new MessageList();
      messageList.add(newMessages, 'input');

      // Should propagate the error instead of silently failing
      await expect(
        processor.processInput({
          messages: newMessages,
          messageList,
          abort: mockAbort,
          requestContext: createRuntimeContextWithMemory('thread-1'),
        }),
      ).rejects.toThrow('Storage error');
    });

    it('should return original messages when no threadId', async () => {
      processor = new MessageHistory({
        storage: mockStorage,
        // No threadId
      });

      const newMessages: MastraDBMessage[] = [
        {
          id: 'msg-1',
          role: 'user',
          content: { format: 2, content: 'New', parts: [{ type: 'text', text: 'New' }] },
          threadId: 'thread-1',
          createdAt: new Date(),
        },
      ];

      const messageList = new MessageList();
      messageList.add(newMessages, 'input');

      // Don't pass requestContext to simulate no threadId
      const result = await processor.processInput({
        messages: newMessages,
        messageList,
        abort: mockAbort,
      });

      const resultMessages = result instanceof MessageList ? result.get.all.db() : result;
      expect(resultMessages).toEqual(newMessages);
    });

    it('should handle assistant messages with tool calls', async () => {
      const historicalMessages: MastraDBMessage[] = [
        {
          id: 'msg-1',
          role: 'assistant' as const,
          content: {
            format: 2,
            parts: [
              { type: 'text', text: 'Let me calculate that' },
              {
                type: 'tool-invocation',
                toolInvocation: {
                  state: 'call',
                  toolCallId: 'call-1',
                  toolName: 'calculator',
                  args: { a: 1, b: 2 },
                },
              },
            ],
          },
          threadId: 'thread-1',
          createdAt: new Date(),
        },
      ];

      mockStorage.setMessages(historicalMessages);

      processor = new MessageHistory({
        storage: mockStorage,
      });

      const messageList1 = new MessageList();

      const result = await processor.processInput({
        messages: [],
        messageList: messageList1,
        abort: mockAbort,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const resultMessages = result instanceof MessageList ? result.get.all.db() : result;
      expect(resultMessages).toHaveLength(1);
      expect(resultMessages[0].role).toBe('assistant');
      expect(resultMessages[0].content.parts).toHaveLength(2);
      expect(resultMessages[0].content.parts?.[1].type).toBe('tool-invocation');
    });

    it('should handle tool result messages', async () => {
      const historicalMessages: MastraDBMessage[] = [
        {
          id: 'msg-1',
          role: 'assistant' as const,
          content: {
            format: 2,
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: {
                  state: 'result',
                  toolCallId: 'call-1',
                  toolName: 'calculator',
                  args: {},
                  result: { result: 3 },
                },
              },
            ],
          },
          threadId: 'thread-1',
          createdAt: new Date(),
        },
      ];

      mockStorage.setMessages(historicalMessages);

      processor = new MessageHistory({
        storage: mockStorage,
      });

      const messageList2 = new MessageList();

      const result = await processor.processInput({
        messages: [],
        messageList: messageList2,
        abort: mockAbort,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const resultMessages = result instanceof MessageList ? result.get.all.db() : result;
      expect(resultMessages).toHaveLength(1);
      expect(resultMessages[0].role).toBe('assistant');
      expect(resultMessages[0].content.parts?.[0].type).toBe('tool-invocation');
    });
  });

  describe('processOutputResult', () => {
    it('saves a stored message marked for resave, once, with the response', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({ id: 'thread-1', title: 'T', metadata: {} }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;
      const processor = new MessageHistory({ storage: mockStorage });
      const stored = (id: string, text: string): MastraDBMessage => ({
        id,
        role: 'user',
        threadId: 'thread-1',
        content: { format: 2, parts: [{ type: 'text', text }] },
        createdAt: new Date('2024-01-01T00:00:01Z'),
      });
      const messageList = new MessageList({ threadId: 'thread-1' });
      messageList.add([stored('old-1', 'old one'), stored('old-2', 'old two')], 'memory');
      messageList.add(
        {
          id: 'reply',
          role: 'assistant',
          content: { format: 2, parts: [{ type: 'text', text: 'Hi' }] },
          createdAt: new Date('2024-01-01T00:00:03Z'),
        },
        'response',
      );
      messageList.markForResave(messageList.get.remembered.db()[0]!);

      await processor.processOutputResult({
        messageList,
        messages: [],
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const saved = (mockStorage.saveMessages as any).mock.calls[0][0].messages.map((m: MastraDBMessage) => m.id);
      expect(saved.sort()).toEqual(['old-1', 'reply']);
    });

    it('should save user, assistant, and tool messages', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const messages: MastraDBMessage[] = [
        {
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'Hello' }] },
          id: 'msg-1',
          createdAt: new Date('2024-01-01T00:00:01Z'),
        },
        {
          role: 'assistant',
          content: {
            format: 2,
            parts: [
              { type: 'text', text: 'Hi there!' },
              {
                type: 'tool-invocation',
                toolInvocation: {
                  state: 'result',
                  toolCallId: 'tool-1',
                  toolName: 'search',
                  args: {},
                  result: 'Tool result',
                },
              },
            ],
          },
          id: 'msg-2',
          createdAt: new Date('2024-01-01T00:00:02Z'),
        },
      ];

      const messageList = new MessageList().add(messages, `response`).addSystem({
        role: 'system',
        content: 'You are a helpful assistant',
        id: 'msg-0',
        createdAt: new Date('2024-01-01T00:00:00Z'),
      });
      const result = await processor.processOutputResult({
        messageList,
        messages,
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      expect(result.get.response.db()).toEqual(messages);
      expect(mockStorage.saveMessages).toHaveBeenCalledWith({
        messages: expect.arrayContaining([
          expect.objectContaining({
            id: 'msg-1',
            role: 'user',
            content: expect.objectContaining({
              format: 2,
              parts: expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'Hello' })]),
            }),
            createdAt: expect.any(Date),
          }),
          expect.objectContaining({
            id: 'msg-2',
            role: 'assistant',
            content: expect.objectContaining({
              format: 2,
              parts: expect.arrayContaining([
                expect.objectContaining({ type: 'text', text: 'Hi there!' }),
                expect.objectContaining({
                  type: 'tool-invocation',
                  toolInvocation: expect.objectContaining({
                    state: 'result',
                  }),
                }),
              ]),
            }),
            createdAt: expect.any(Date),
          }),
        ]),
      });
      // System message should NOT be saved
      expect(mockStorage.saveMessages).toHaveBeenCalledWith({
        messages: expect.not.arrayContaining([expect.objectContaining({ role: 'system' })]),
      });
    });

    it('persists an accumulated response as one message when processors use an iteration-split view', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
      } as unknown as MemoryStorage;
      const processor = new MessageHistory({ storage: mockStorage });
      const messageList = new MessageList({ generateMessageId: () => 'earlier-response' }).add(
        {
          role: 'assistant',
          content: {
            format: 2,
            parts: [
              { type: 'reasoning', reasoning: 'thinking', details: [] },
              { type: 'text', text: 'answer' },
            ],
          },
          id: 'response',
          createdAt: new Date('2024-01-01T00:00:00Z'),
        },
        'response',
      );
      messageList.splitResponseMessageAtPartOffset('response', 1);

      const result = await processor.processOutputResult({
        messageList,
        messages: messageList.get.response.db(),
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      expect(result.get.response.db()).toHaveLength(2);
      expect(mockStorage.saveMessages).toHaveBeenCalledWith({
        messages: [
          expect.objectContaining({
            id: 'response',
            content: expect.objectContaining({
              parts: [
                expect.objectContaining({ type: 'reasoning', reasoning: 'thinking' }),
                expect.objectContaining({ type: 'text', text: 'answer' }),
              ],
            }),
          }),
        ],
      });
    });

    it('should persist the input of a failed run that produced no output', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const messages: MastraDBMessage[] = [
        {
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'User message' }] },
          id: 'msg-2',
          createdAt: new Date(),
        },
      ];

      // Provider errored before producing any output: only input exists.
      const messageList = new MessageList().add(messages, `input`);
      const result = await processor.processOutputResult({
        messageList,
        messages,
        result: {
          text: '',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          finishReason: 'error',
          steps: [],
        },
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      expect(result).toBe(messageList);
      expect(mockStorage.saveMessages).toHaveBeenCalledWith({
        messages: [expect.objectContaining({ id: 'msg-2', role: 'user' })],
      });
    });

    it('should persist a failed run that produced output', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const userMessage: MastraDBMessage = {
        role: 'user',
        content: { format: 2, parts: [{ type: 'text', text: 'User message' }] },
        id: 'msg-2',
        createdAt: new Date(),
      };
      const assistantMessage: MastraDBMessage = {
        role: 'assistant',
        content: { format: 2, parts: [{ type: 'text', text: 'Partial response' }] },
        id: 'msg-3',
        createdAt: new Date(),
      };

      const messageList = new MessageList().add([userMessage], `input`).add([assistantMessage], `response`);
      await processor.processOutputResult({
        messageList,
        messages: [userMessage, assistantMessage],
        result: {
          text: 'Partial response',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          finishReason: 'error',
          steps: [],
        },
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      expect(mockStorage.saveMessages).toHaveBeenCalled();
    });

    it('should persist a user plus error-only assistant through the ordinary path', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const userMessage: MastraDBMessage = {
        role: 'user',
        content: { format: 2, parts: [{ type: 'text', text: 'User message' }] },
        id: 'msg-2',
        createdAt: new Date(),
      };
      const messageList = new MessageList().add([userMessage], `input`);

      // A terminal failure recorded as an `error` part produces a real assistant
      // response message, which is saved alongside the user message.
      recordTerminalErrorMessage({
        messageList,
        attemptId: 'msg-3',
        activeId: 'msg-3',
        error: new Error('provider exploded'),
      });

      await processor.processOutputResult({
        messageList,
        messages: messageList.get.all.db(),
        result: {
          text: '',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          finishReason: 'error',
          steps: [],
        },
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      expect(mockStorage.saveMessages).toHaveBeenCalledTimes(1);
      const saved = (mockStorage.saveMessages as any).mock.calls[0][0].messages as MastraDBMessage[];
      expect(saved.map(message => message.role)).toEqual(['user', 'assistant']);
      expect(saved[1]?.id).toBe('msg-3');
      expect(saved[1]?.content.parts).toEqual([
        {
          type: 'error',
          error: { name: 'Error', message: 'provider exploded' },
          createdAt: expect.any(Number),
        },
      ]);
    });

    it('should preserve partial parts alongside the persisted error part', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const userMessage: MastraDBMessage = {
        role: 'user',
        content: { format: 2, parts: [{ type: 'text', text: 'User message' }] },
        id: 'msg-2',
        createdAt: new Date(),
      };
      const partialAssistant: MastraDBMessage = {
        role: 'assistant',
        content: { format: 2, parts: [{ type: 'text', text: 'Partial response' }] },
        id: 'msg-3',
        createdAt: new Date(),
      };
      const messageList = new MessageList().add([userMessage], `input`).add([partialAssistant], `response`);

      // The response id rotated after the partial output was stored, so the
      // error part has to land on the attempt's record instead of a new one.
      recordTerminalErrorMessage({
        messageList,
        attemptId: 'msg-3',
        activeId: 'msg-rotated',
        error: new Error('stream broke'),
      });

      await processor.processOutputResult({
        messageList,
        messages: messageList.get.all.db(),
        result: {
          text: 'Partial response',
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          finishReason: 'error',
          steps: [],
        },
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      expect(mockStorage.saveMessages).toHaveBeenCalledTimes(1);
      const saved = (mockStorage.saveMessages as any).mock.calls[0][0].messages as MastraDBMessage[];

      expect(saved.map(message => message.role)).toEqual(['user', 'assistant']);
      const assistant = saved.find(message => message.role === 'assistant');
      expect(assistant?.id).toBe('msg-3');
      expect(assistant?.content.parts.map(part => part.type)).toEqual(['text', 'error']);
      expect(assistant?.content.parts.find(part => part.type === 'text')).toMatchObject({ text: 'Partial response' });
      expect(assistant?.content.parts.find(part => part.type === 'error')).toMatchObject({
        error: { name: 'Error', message: 'stream broke' },
      });
    });

    it('should filter out ONLY system messages', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const messages: MastraDBMessage[] = [
        {
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'User message' }] },
          id: 'msg-2',
          createdAt: new Date(),
        },
        {
          role: 'assistant',
          content: { format: 2, parts: [{ type: 'text', text: 'Assistant response' }] },
          id: 'msg-4',
          createdAt: new Date(),
        },
      ];

      const messageList = new MessageList().add(messages, `input`).addSystem('System prompt 3');
      await processor.processOutputResult({
        messageList,
        messages,
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const savedMessages = (mockStorage.saveMessages as any).mock.calls[0][0].messages;
      expect(savedMessages).toHaveLength(2);
      expect(savedMessages.every((m: any) => m.role !== 'system')).toBe(true);
    });

    it('should not persist system messages even when passed directly to persistMessages', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const messages: MastraDBMessage[] = [
        {
          role: 'system',
          content: { format: 2, parts: [{ type: 'text', text: 'Runtime-only system instruction' }] },
          id: 'msg-system',
          createdAt: new Date(),
        },
        {
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'User message' }] },
          id: 'msg-user',
          createdAt: new Date(),
        },
      ];

      await processor.persistMessages({ messages, threadId: 'thread-1' });

      expect(mockStorage.saveMessages).toHaveBeenCalledWith({
        messages: [expect.objectContaining({ id: 'msg-user', role: 'user' })],
      });
    });

    it('should drop a step left with only signed reasoning when its updateWorkingMemory call is stripped (#22798)', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({ id: 'thread-1', title: 'Test Thread', metadata: {} }),
      } as unknown as MemoryStorage;
      const processor = new MessageHistory({ storage: mockStorage });

      const reasoning = (signature: string) => ({
        type: 'reasoning' as const,
        reasoning: '',
        details: [{ type: 'text' as const, text: `thinking ${signature}`, signature }],
        providerMetadata: { anthropic: { signature } },
      });
      const workingMemoryCall = {
        state: 'result' as const,
        toolCallId: 'wm-1',
        toolName: 'updateWorkingMemory',
        args: { memory: '# User\n- Lives in Paris' },
        result: { success: true },
      };

      await processor.persistMessages({
        threadId: 'thread-1',
        messages: [
          {
            id: 'assistant-1',
            role: 'assistant',
            createdAt: new Date(),
            content: {
              format: 2,
              parts: [
                { type: 'step-start' },
                reasoning('SIG_A'),
                { type: 'tool-invocation', toolInvocation: workingMemoryCall },
                { type: 'step-start' },
                reasoning('SIG_B'),
                { type: 'text', text: 'Noted.' },
              ],
              toolInvocations: [workingMemoryCall],
            },
          },
        ],
      });

      const [saved] = (mockStorage.saveMessages as any).mock.calls[0][0].messages as MastraDBMessage[];
      expect(saved!.content.parts).toEqual([
        { type: 'step-start' },
        reasoning('SIG_B'),
        { type: 'text', text: 'Noted.' },
      ]);
      expect(saved!.content.toolInvocations).toBeUndefined();
    });

    it('forwards only persisted generated IDs through the internal persistence hook', async () => {
      const persistMessages = vi.fn().mockResolvedValue({ messages: [] });
      const mockStorage = {
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessagesById: vi.fn().mockResolvedValue({ messages: [] }),
      } as unknown as MemoryStorage;
      const processor = new MessageHistory({ storage: mockStorage, persistMessages });
      const generated = {
        role: 'assistant' as const,
        content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'Generated response' }] },
        id: 'generated',
        createdAt: new Date(),
      };
      const system = {
        role: 'system' as const,
        content: { format: 2 as const, parts: [{ type: 'text' as const, text: 'Runtime instruction' }] },
        id: 'system',
        createdAt: new Date(),
      };

      await processor.persistMessages({
        messages: [system, generated],
        generatedMessageIds: [system.id, generated.id],
        threadId: 'thread-1',
      });

      expect(persistMessages).toHaveBeenCalledWith({ messages: [generated] }, [generated.id]);
    });

    it('delegates missing-thread creation to validated persistence without raw storage side effects', async () => {
      const error = new Error('invalid generated batch');
      const persistMessages = vi.fn().mockRejectedValue(error);
      const mockStorage = {
        getThreadById: vi.fn().mockResolvedValue(null),
        saveThread: vi.fn().mockResolvedValue(undefined),
        deleteThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;
      const processor = new MessageHistory({ storage: mockStorage, persistMessages });
      const generated: MastraDBMessage = {
        role: 'assistant',
        threadId: 'thread-1',
        resourceId: 'resource-1',
        content: { format: 2, parts: [{ type: 'text', text: 'Generated response' }] },
        id: 'generated',
        createdAt: new Date(),
      };

      await expect(
        processor.persistMessages({
          messages: [generated],
          generatedMessageIds: [generated.id],
          threadId: 'thread-1',
          resourceId: 'resource-1',
        }),
      ).rejects.toBe(error);
      expect(persistMessages).toHaveBeenCalledWith(
        {
          messages: [generated],
          thread: expect.objectContaining({ id: 'thread-1', resourceId: 'resource-1' }),
        },
        [generated.id],
      );
      expect(mockStorage.saveThread).not.toHaveBeenCalled();
      expect(mockStorage.deleteThread).not.toHaveBeenCalled();
    });

    it('delegates explicit-only missing-thread creation when the hook supports atomic creation', async () => {
      const persistMessages = vi.fn().mockResolvedValue({ messages: [] });
      const mockStorage = {
        getThreadById: vi.fn().mockResolvedValue(null),
        saveThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;
      const processor = new MessageHistory({
        storage: mockStorage,
        persistMessages,
        persistMessagesCreatesThread: true,
      });
      const explicit: MastraDBMessage = {
        role: 'user',
        threadId: 'thread-1',
        resourceId: 'resource-1',
        content: { format: 2, parts: [{ type: 'text', text: 'Explicit input' }] },
        id: 'explicit',
        createdAt: new Date(),
      };

      await processor.persistMessages({ messages: [explicit], threadId: 'thread-1', resourceId: 'resource-1' });

      expect(persistMessages).toHaveBeenCalledWith(
        {
          messages: [explicit],
          thread: expect.objectContaining({ id: 'thread-1', resourceId: 'resource-1' }),
        },
        [],
      );
      expect(mockStorage.saveThread).not.toHaveBeenCalled();
    });

    it('preserves caller order for equal-timestamp mixed messages regardless of lexical IDs', async () => {
      const persistMessages = vi.fn().mockResolvedValue({ messages: [] });
      const mockStorage = {
        getThreadById: vi.fn().mockResolvedValue({ id: 'thread-1', resourceId: 'resource-1' }),
      } as unknown as MemoryStorage;
      const processor = new MessageHistory({ storage: mockStorage, persistMessages });
      const createdAt = new Date(1);
      const explicit: MastraDBMessage = {
        role: 'user',
        threadId: 'thread-1',
        resourceId: 'resource-1',
        content: { format: 2, parts: [{ type: 'text', text: 'explicit' }] },
        id: 'z-explicit',
        createdAt,
      };
      const generated: MastraDBMessage = {
        ...explicit,
        role: 'assistant',
        content: { format: 2, parts: [{ type: 'text', text: 'generated' }] },
        id: 'a-generated',
      };

      await processor.persistMessages({
        messages: [explicit, generated],
        generatedMessageIds: [generated.id],
        threadId: 'thread-1',
        resourceId: 'resource-1',
      });

      expect(persistMessages).toHaveBeenCalledWith({ messages: [explicit, generated] }, [generated.id]);
    });

    it('should drop transient signals but keep normal signals when persisting', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const transientSignal = createSignal({
        id: 'sig-transient',
        type: 'reactive',
        contents: 'Steering reminder — not retained',
        transient: true,
      }).toDBMessage({ threadId: 'thread-1' });
      const persistedSignal = createSignal({
        id: 'sig-persisted',
        type: 'reactive',
        contents: 'Regular signal — stored',
      }).toDBMessage({ threadId: 'thread-1' });

      const messages: MastraDBMessage[] = [
        transientSignal,
        persistedSignal,
        {
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'User message' }] },
          id: 'msg-user',
          createdAt: new Date(),
        },
      ];

      await processor.persistMessages({ messages, threadId: 'thread-1' });

      const savedMessages = (mockStorage.saveMessages as any).mock.calls[0][0].messages as MastraDBMessage[];
      const savedIds = savedMessages.map(m => m.id);
      expect(savedIds).toContain('sig-persisted');
      expect(savedIds).toContain('msg-user');
      expect(savedIds).not.toContain('sig-transient');
    });

    it('should preserve dynamic system reminders in persisted non-system messages to avoid cache invalidation and re-injection', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const reminderMarkup =
        '<system-reminder type="dynamic-agents-md" path="/repo/packages/core/AGENTS.md">Core guidance</system-reminder>';

      const messages: MastraDBMessage[] = [
        {
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: reminderMarkup }] },
          id: 'msg-reminder',
          createdAt: new Date(),
        },
      ];

      const messageList = new MessageList().add(messages, `input`);
      await processor.processOutputResult({
        messageList,
        messages,
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const savedMessages = (mockStorage.saveMessages as any).mock.calls[0][0].messages as MastraDBMessage[];
      expect(savedMessages).toHaveLength(1);
      expect(savedMessages[0]).toEqual(
        expect.objectContaining({
          role: 'user',
          content: expect.objectContaining({
            parts: [expect.objectContaining({ type: 'text', text: reminderMarkup })],
          }),
        }),
      );
    });

    it('should not rewrite an existing thread row when persisting messages', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: { createdAt: new Date('2024-01-01') },
        }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const messages: MastraDBMessage[] = [
        {
          id: 'msg-1',
          role: 'user' as const,
          content: { format: 2, parts: [{ type: 'text', text: 'Hello' }] },
          createdAt: new Date(),
        },
      ];

      const messageList = new MessageList().add(messages, `input`);

      await processor.processOutputResult({
        messages,
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
        messageList,
      });

      // Writing back the row we just read would clobber a title generated
      // concurrently with this save.
      expect(mockStorage.updateThread).not.toHaveBeenCalled();
    });

    it('should return original messages when no threadId', async () => {
      const mockStorage = {
        saveMessages: vi.fn(),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
        // No threadId
      });

      const messages: MastraDBMessage[] = [
        {
          id: 'msg-1',
          role: 'user' as const,
          content: { format: 2, parts: [{ type: 'text', text: 'Hello' }] },
          createdAt: new Date(),
        },
      ];

      const messageList = new MessageList().add(messages, `input`);
      const result = await processor.processOutputResult({
        messageList,
        messages,
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        // No requestContext, so no threadId
      });

      expect(result.get.input.db()).toEqual(messages);
      expect(mockStorage.saveMessages).not.toHaveBeenCalled();
    });

    it('should handle messages with only system messages', async () => {
      const mockStorage = {
        saveMessages: vi.fn(),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const messageList = new MessageList().addSystem(['System message 1', 'System message 2']);
      await processor.processOutputResult({
        messageList,
        messages: [],
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      expect(mockStorage.saveMessages).not.toHaveBeenCalled();
    });

    it('should preserve existing message IDs', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const messages: MastraDBMessage[] = [
        {
          role: 'user' as const,
          content: { format: 2, parts: [{ type: 'text', text: 'Hello' }] },
          id: 'existing-id-123',
          createdAt: new Date(),
        },
      ];

      const messageList = new MessageList().add(messages, `input`);
      await processor.processOutputResult({
        messageList,
        messages,
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const savedMessages = (mockStorage.saveMessages as any).mock.calls[0][0].messages;
      expect(savedMessages[0].id).toBe('existing-id-123');
    });

    it('should preserve leading/trailing whitespace in text parts that have no working memory tags', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      // Token-boundary splits produce parts with meaningful leading whitespace
      // (e.g. ' access'). Trimming these corrupts the concatenated output.
      const messages: MastraDBMessage[] = [
        {
          role: 'assistant',
          content: {
            format: 2,
            parts: [
              { type: 'text', text: 'You can' },
              { type: 'text', text: ' access' },
              { type: 'text', text: ' the data.' },
            ],
          },
          id: 'msg-1',
          createdAt: new Date('2024-01-01T00:00:01Z'),
        },
      ];

      const messageList = new MessageList().add(messages, `response`);
      await processor.processOutputResult({
        messageList,
        messages,
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const savedMessages = (mockStorage.saveMessages as any).mock.calls[0][0].messages;
      const savedParts = savedMessages[0].content.parts.filter((p: any) => p.type === 'text');
      expect(savedParts.map((p: any) => p.text)).toEqual(['You can', ' access', ' the data.']);
      expect(savedParts.map((p: any) => p.text).join('')).toBe('You can access the data.');
    });

    it('should strip working memory tags and trim only the parts that contained tags', async () => {
      const mockStorage = {
        saveMessages: vi.fn().mockResolvedValue(undefined),
        getThreadById: vi.fn().mockResolvedValue({
          id: 'thread-1',
          title: 'Test Thread',
          metadata: {},
        }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
      } as unknown as MemoryStorage;

      const processor = new MessageHistory({
        storage: mockStorage,
      });

      const messages: MastraDBMessage[] = [
        {
          role: 'assistant',
          content: {
            format: 2,
            parts: [
              { type: 'text', text: 'Saved.\n<working_memory>secret</working_memory>' },
              { type: 'text', text: ' untouched ' },
            ],
          },
          id: 'msg-1',
          createdAt: new Date('2024-01-01T00:00:01Z'),
        },
      ];

      const messageList = new MessageList().add(messages, `response`);
      await processor.processOutputResult({
        messageList,
        messages,
        abort: ((reason?: string) => {
          throw new Error(reason || 'Aborted');
        }) as (reason?: string) => never,
        requestContext: createRuntimeContextWithMemory('thread-1'),
      });

      const savedMessages = (mockStorage.saveMessages as any).mock.calls[0][0].messages;
      const savedParts = savedMessages[0].content.parts.filter((p: any) => p.type === 'text');
      // The part with a tag is stripped and trimmed; the untouched part keeps its whitespace.
      expect(savedParts.map((p: any) => p.text)).toEqual(['Saved.', ' untouched ']);
    });
  });

  describe('persistMessages save notifications (#33021)', () => {
    const THREAD_ID = 'thread-1';
    const RESOURCE_ID = 'resource-1';
    const NOTIFICATION_TIME = 1700000000000;

    let saves: number[] = [];
    let unsubscribe: (() => void) | undefined;

    const existingThread = () => ({
      id: THREAD_ID,
      resourceId: RESOURCE_ID,
      title: 'Test Thread',
      metadata: {},
    });

    const generatedMessage = (id: string): MastraDBMessage => ({
      id,
      role: 'assistant',
      threadId: THREAD_ID,
      resourceId: RESOURCE_ID,
      createdAt: new Date(1),
      content: { format: 2, parts: [{ type: 'text', text: 'Generated response' }] },
    });

    const explicitMessage = (id = 'explicit'): MastraDBMessage => ({
      id,
      role: 'user',
      threadId: THREAD_ID,
      resourceId: RESOURCE_ID,
      createdAt: new Date(1),
      content: { format: 2, parts: [{ type: 'text', text: 'Explicit input' }] },
    });

    const storageWithExistingThread = (overrides: Record<string, unknown> = {}) =>
      ({
        getThreadById: vi.fn().mockResolvedValue(existingThread()),
        saveThread: vi.fn().mockResolvedValue(undefined),
        deleteThread: vi.fn().mockResolvedValue(undefined),
        saveMessages: vi.fn().mockResolvedValue(undefined),
        listMessagesById: vi.fn().mockResolvedValue({ messages: [] }),
        listMessages: vi.fn().mockResolvedValue({ messages: [], total: 0 }),
        updateThread: vi.fn().mockResolvedValue(undefined),
        ...overrides,
      }) as unknown as MemoryStorage;

    beforeEach(() => {
      saves = [];
      vi.spyOn(Date, 'now').mockReturnValue(NOTIFICATION_TIME);
      unsubscribe = onThreadMessagesSaved({ threadId: THREAD_ID, resourceId: RESOURCE_ID }, savedAt => {
        saves.push(savedAt);
      });
    });

    afterEach(() => {
      unsubscribe?.();
      unsubscribe = undefined;
      vi.restoreAllMocks();
    });

    it('notifies after a generated-message hook save, and only once the hook resolves', async () => {
      let markHookEntered: () => void = () => {};
      const hookEntered = new Promise<void>(resolve => {
        markHookEntered = () => resolve();
      });
      let releaseHook: () => void = () => {};
      const hookGate = new Promise<void>(resolve => {
        releaseHook = () => resolve();
      });

      const persistMessages = vi.fn().mockImplementation(async () => {
        markHookEntered();
        await hookGate;
        return { messages: [] };
      });
      const processorWithHook = new MessageHistory({
        storage: storageWithExistingThread(),
        persistMessages,
      });

      const generated = generatedMessage('generated');
      const saving = processorWithHook.persistMessages({
        messages: [generated],
        generatedMessageIds: [generated.id],
        threadId: THREAD_ID,
        resourceId: RESOURCE_ID,
      });

      await hookEntered;
      expect(persistMessages).toHaveBeenCalledTimes(1);
      expect(saves).toEqual([]);

      releaseHook();
      await saving;
      expect(saves).toEqual([NOTIFICATION_TIME]);
    });

    it('notifies after an atomic explicit-message hook save that creates the thread', async () => {
      const persistMessages = vi.fn().mockResolvedValue({ messages: [] });
      const processorWithHook = new MessageHistory({
        storage: storageWithExistingThread({ getThreadById: vi.fn().mockResolvedValue(null) }),
        persistMessages,
        persistMessagesCreatesThread: true,
      });

      const explicit = explicitMessage();
      await processorWithHook.persistMessages({
        messages: [explicit],
        threadId: THREAD_ID,
        resourceId: RESOURCE_ID,
      });

      expect(persistMessages).toHaveBeenCalledWith(
        {
          messages: [explicit],
          thread: expect.objectContaining({ id: THREAD_ID, resourceId: RESOURCE_ID }),
        },
        [],
      );
      expect(saves).toEqual([NOTIFICATION_TIME]);
    });

    it('notifies after the remaining explicit-message hook save, including its raw thread write', async () => {
      const persistMessages = vi.fn().mockResolvedValue({ messages: [] });
      const storage = storageWithExistingThread({ getThreadById: vi.fn().mockResolvedValue(null) });
      const processorWithHook = new MessageHistory({ storage, persistMessages });

      const explicit = explicitMessage();
      await processorWithHook.persistMessages({
        messages: [explicit],
        threadId: THREAD_ID,
        resourceId: RESOURCE_ID,
      });

      expect(persistMessages).toHaveBeenCalledWith({ messages: [explicit] }, []);
      expect((storage as any).saveThread).toHaveBeenCalledTimes(1);
      expect((storage as any).saveThread).toHaveBeenCalledWith({
        thread: expect.objectContaining({ id: THREAD_ID, resourceId: RESOURCE_ID }),
      });
      expect(saves).toEqual([NOTIFICATION_TIME]);
    });

    it('keeps the direct-storage notification as a control', async () => {
      const storage = storageWithExistingThread();
      const processorWithoutHook = new MessageHistory({ storage });

      const explicit = explicitMessage();
      await processorWithoutHook.persistMessages({
        messages: [explicit],
        threadId: THREAD_ID,
        resourceId: RESOURCE_ID,
      });

      expect((storage as any).saveMessages).toHaveBeenCalledWith({ messages: [explicit] });
      expect(saves).toEqual([NOTIFICATION_TIME]);
    });

    it('does not notify when either persistence hook branch rejects', async () => {
      const scenarios: { name: string; messages: MastraDBMessage[]; generatedMessageIds?: string[] }[] = [
        {
          name: 'generated-message branch',
          messages: [generatedMessage('generated')],
          generatedMessageIds: ['generated'],
        },
        { name: 'explicit-message branch', messages: [explicitMessage()] },
      ];

      for (const scenario of scenarios) {
        const error = new Error(`invalid batch: ${scenario.name}`);
        const persistMessages = vi.fn().mockRejectedValue(error);
        const processorWithHook = new MessageHistory({
          storage: storageWithExistingThread(),
          persistMessages,
        });

        await expect(
          processorWithHook.persistMessages({
            messages: scenario.messages,
            generatedMessageIds: scenario.generatedMessageIds,
            threadId: THREAD_ID,
            resourceId: RESOURCE_ID,
          }),
        ).rejects.toBe(error);

        expect(persistMessages).toHaveBeenCalledTimes(1);
      }

      expect(saves).toEqual([]);
    });

    it('stays silent on the early returns that never persist anything', async () => {
      const persistMessages = vi.fn().mockResolvedValue({ messages: [] });
      const storage = storageWithExistingThread();
      const processorWithHook = new MessageHistory({ storage, persistMessages });

      await processorWithHook.persistMessages({
        messages: [],
        threadId: THREAD_ID,
        resourceId: RESOURCE_ID,
      });

      const systemOnly: MastraDBMessage = {
        id: 'system-only',
        role: 'system',
        threadId: THREAD_ID,
        resourceId: RESOURCE_ID,
        createdAt: new Date(1),
        content: { format: 2, parts: [{ type: 'text', text: 'You are a helpful assistant.' }] },
      };
      await processorWithHook.persistMessages({
        messages: [systemOnly],
        generatedMessageIds: [systemOnly.id],
        threadId: THREAD_ID,
        resourceId: RESOURCE_ID,
      });

      expect(persistMessages).not.toHaveBeenCalled();
      expect((storage as any).saveMessages).not.toHaveBeenCalled();
      expect(saves).toEqual([]);
    });
  });
});
