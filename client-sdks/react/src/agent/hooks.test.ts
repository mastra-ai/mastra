// @vitest-environment jsdom
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { TaskItem } from '@mastra/core/signals';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_MESSAGE_ID_KEY } from '../lib/mastra-db';
import type { MastraDBMessageMetadata } from '../lib/mastra-db';
import type { ClientToolsInput } from './types';

// Capture spies that every constructed MastraClient instance will expose via
// getAgent(). This lets us assert what the React hook actually forwards to the
// underlying client-js Agent methods.
const sendSignalMock = vi.fn(async () => ({ accepted: true, runId: 'run-mock' }));
const sendMessageMock = vi.fn(async (_params?: unknown) => ({ accepted: true, runId: 'run-mock' }));
let nextApproveToolCallChunks: Array<any> = [];
const approveToolCallProcessDataStreamMock = vi.fn(
  async ({ onChunk }: { onChunk: (chunk: any) => Promise<void> | void }) => {
    for (const chunk of nextApproveToolCallChunks) {
      await onChunk(chunk);
    }
  },
);
const approveToolCallMock = vi.fn(async () => ({
  body: { cancel: vi.fn() },
  processDataStream: approveToolCallProcessDataStreamMock,
}));
const resumeStreamMock = vi.fn(async () => ({
  body: { cancel: vi.fn() },
  processDataStream: approveToolCallProcessDataStreamMock,
}));
const sendToolApprovalMock = vi.fn(async () => ({
  accepted: true,
  runId: 'run-approval',
  toolCallId: 'tool-call-approval-1',
}));
const declineToolCallMock = vi.fn(async () => ({
  body: { cancel: vi.fn() },
  processDataStream: async () => {
    /* no chunks */
  },
}));
const streamMock = vi.fn(async () => ({
  body: { cancel: vi.fn() },
  processDataStream: async () => {
    /* no chunks */
  },
}));

// Controllable subscribe-to-thread stream: each test installs an async chunk
// producer that simulates the server pushing chunks over the open subscription.
let nextSubscribeChunks: Array<any> = [];
let keepSubscriptionOpen = false;
let emitLateSubscriptionChunk: ((chunk: any) => Promise<void>) | undefined;
let omitThreadSubscriptionUnsubscribe = false;
const constructedClientOptions: any[] = [];
const threadSubscriptionAbortMock = vi.fn(async () => true);
const threadSubscriptionUnsubscribeMock = vi.fn();
const abortThreadMock = vi.fn(async (_params: any, _options?: any): Promise<any> => ({ aborted: true }));
const subscribeToThreadMock = vi.fn(async (_params: any) => {
  const chunks = nextSubscribeChunks;
  const subscription: {
    abort: typeof threadSubscriptionAbortMock;
    unsubscribe?: typeof threadSubscriptionUnsubscribeMock;
    processDataStream: ({ onChunk }: { onChunk: (chunk: any) => Promise<void> | void }) => Promise<void>;
  } = {
    abort: threadSubscriptionAbortMock,
    processDataStream: async ({ onChunk }: { onChunk: (chunk: any) => Promise<void> | void }) => {
      for (const chunk of chunks) {
        await onChunk(chunk);
      }
      if (keepSubscriptionOpen) {
        emitLateSubscriptionChunk = async chunk => {
          await onChunk(chunk);
        };
        await new Promise(() => {});
      }
    },
  };
  if (!omitThreadSubscriptionUnsubscribe) {
    subscription.unsubscribe = threadSubscriptionUnsubscribeMock;
  }
  return subscription;
});
const generateMock = vi.fn(
  async (): Promise<{
    response: { uiMessages: unknown[] };
    finishReason: string;
    suspendPayload?: { toolCallId: string; toolName: string; args: unknown };
  }> => ({
    response: { uiMessages: [] },
    finishReason: 'stop',
  }),
);
const approveToolCallGenerateMock = vi.fn(async () => ({
  response: { uiMessages: [] },
  finishReason: 'stop',
}));
const declineToolCallGenerateMock = vi.fn(async () => ({
  response: { uiMessages: [] },
  finishReason: 'stop',
}));
let nextNetworkChunks: Array<any> = [];
let nextApproveNetworkChunks: Array<any> = [];
let nextDeclineNetworkChunks: Array<any> = [];
const networkResponse = (chunks: Array<any>) => ({
  processDataStream: async ({ onChunk }: { onChunk: (chunk: any) => Promise<void> | void }) => {
    for (const chunk of chunks) {
      await onChunk(chunk);
    }
  },
});
const networkMock = vi.fn(async () => networkResponse(nextNetworkChunks));
const approveNetworkToolCallMock = vi.fn(async () => networkResponse(nextApproveNetworkChunks));
const declineNetworkToolCallMock = vi.fn(async () => networkResponse(nextDeclineNetworkChunks));

vi.mock('@mastra/client-js', () => ({
  MastraClient: class MockMastraClient {
    options: any;
    constructor(options: any) {
      this.options = options;
      constructedClientOptions.push(options);
    }
    getAgent() {
      return {
        sendSignal: sendSignalMock,
        sendMessage: sendMessageMock,
        approveToolCall: approveToolCallMock,
        resumeStream: resumeStreamMock,
        sendToolApproval: sendToolApprovalMock,
        declineToolCall: declineToolCallMock,
        stream: streamMock,
        subscribeToThread: subscribeToThreadMock,
        abortThread: abortThreadMock,
        generate: generateMock,
        approveToolCallGenerate: approveToolCallGenerateMock,
        declineToolCallGenerate: declineToolCallGenerateMock,
        network: networkMock,
        approveNetworkToolCall: approveNetworkToolCallMock,
        declineNetworkToolCall: declineNetworkToolCallMock,
      };
    }
  },
}));

const { useChat } = await import('./hooks');
const { MastraClientProvider } = await import('../mastra-client-context');

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(MastraClientProvider, { baseUrl: 'http://localhost:4111', children });

const toolExecutionStartChunk = (toolName: string, toolCallId: string) => ({
  type: 'tool-execution-start',
  runId: 'run-net-1',
  from: 'AGENT',
  payload: { runId: 'run-net-1', args: { toolName, toolCallId, args: { city: 'sf' } } },
});

const toolExecutionEndChunk = (toolCallId: string, result: unknown) => ({
  type: 'tool-execution-end',
  runId: 'run-net-1',
  from: 'AGENT',
  payload: { toolCallId, result },
});

describe('useChat forwards clientTools', () => {
  const clientTools: ClientToolsInput = {
    testTool: {
      id: 'testTool',
      description: 'A test tool',
      execute: vi.fn(),
    },
  };

  beforeEach(() => {
    sendSignalMock.mockClear();
    sendMessageMock.mockClear();
    approveToolCallMock.mockClear();
    resumeStreamMock.mockClear();
    sendToolApprovalMock.mockClear();
    declineToolCallMock.mockClear();
    approveToolCallProcessDataStreamMock.mockClear();
    streamMock.mockClear();
    subscribeToThreadMock.mockClear();
    threadSubscriptionAbortMock.mockClear();
    threadSubscriptionUnsubscribeMock.mockClear();
    generateMock.mockClear();
    networkMock.mockClear();
    approveNetworkToolCallMock.mockClear();
    declineNetworkToolCallMock.mockClear();
    nextSubscribeChunks = [];
    nextNetworkChunks = [];
    nextApproveNetworkChunks = [];
    nextDeclineNetworkChunks = [];
    nextApproveToolCallChunks = [];
    keepSubscriptionOpen = false;
    omitThreadSubscriptionUnsubscribe = false;
    constructedClientOptions.length = 0;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('uses the legacy stream path by default when threadId is provided', async () => {
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'hi',
        threadId: 'thread-1',
      });
    });

    expect(subscribeToThreadMock).not.toHaveBeenCalled();
    expect(sendSignalMock).not.toHaveBeenCalled();
    expect(streamMock).toHaveBeenCalledTimes(1);
  });

  it('retains the model override for stream approval', async () => {
    const { result } = renderHook(() => useChat({ agentId: 'test-agent' }), { wrapper });

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'hi',
        model: 'google/gemini-2.5-flash',
      });
      await result.current.approveToolCall('tool-call-approval-1');
    });

    expect(streamMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ model: 'google/gemini-2.5-flash' }),
    );
    expect(approveToolCallMock).toHaveBeenCalledWith(expect.objectContaining({ model: 'google/gemini-2.5-flash' }));
  });

  it('uses resumeStream for custom resume data on the legacy stream transport', async () => {
    const { result } = renderHook(
      () => useChat({ agentId: 'test-agent', threadId: 'thread-1', enableThreadSignals: false }),
      { wrapper },
    );
    const resumeData = {
      action: 'approved',
      path: '.mastracode/plans/ship.md',
      title: 'Ship',
      plan: '# Ship',
    };

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'hi',
      });
      await result.current.approveToolCall('submit-plan-call', resumeData);
    });

    expect(resumeStreamMock).toHaveBeenCalledWith(
      resumeData,
      expect.objectContaining({ toolCallId: 'submit-plan-call' }),
    );
    expect(approveToolCallMock).not.toHaveBeenCalled();
  });

  it('resets approval state when custom resume data is rejected on the legacy stream transport', async () => {
    const { result } = renderHook(
      () => useChat({ agentId: 'test-agent', threadId: 'thread-1', enableThreadSignals: false }),
      { wrapper },
    );
    const error = new Error('resume failed');
    let rejectResume!: (error: Error) => void;
    resumeStreamMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectResume = reject;
        }),
    );

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'hi',
      });
    });

    const approval = result.current.approveToolCall('submit-plan-call', { action: 'approved' });
    await waitFor(() => {
      expect(result.current.toolCallApprovals).toHaveProperty('submit-plan-call', { status: 'approved' });
      expect(result.current.isRunning).toBe(true);
    });

    let rejection: unknown;
    await act(async () => {
      rejectResume(error);
      try {
        await approval;
      } catch (caught) {
        rejection = caught;
      }
    });

    expect(rejection).toBe(error);
    expect(result.current.toolCallApprovals).not.toHaveProperty('submit-plan-call');
    expect(result.current.isRunning).toBe(false);
  });

  it('rolls back a failed generate approval so the chat is not stuck running', async () => {
    const { result } = renderHook(() => useChat({ agentId: 'test-agent' }), { wrapper });
    const error = new Error('approve generate failed');
    generateMock.mockResolvedValueOnce({
      finishReason: 'suspended',
      suspendPayload: { toolCallId: 'tool-call-generate-1', toolName: 'askUser', args: {} },
      response: { uiMessages: [] },
    });
    let rejectApproval!: (error: Error) => void;
    approveToolCallGenerateMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectApproval = reject;
        }),
    );

    await act(async () => {
      await result.current.sendMessage({
        mode: 'generate',
        message: 'hi',
      });
    });

    const approval = result.current.approveToolCallGenerate('tool-call-generate-1');
    await waitFor(() => {
      expect(result.current.toolCallApprovals).toHaveProperty('tool-call-generate-1', { status: 'approved' });
      expect(result.current.isRunning).toBe(true);
    });

    let rejection: unknown;
    await act(async () => {
      rejectApproval(error);
      try {
        await approval;
      } catch (caught) {
        rejection = caught;
      }
    });

    expect(rejection).toBe(error);
    expect(approveToolCallGenerateMock).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'tool-call-generate-1' }),
    );
    expect(result.current.toolCallApprovals).not.toHaveProperty('tool-call-generate-1');
    expect(result.current.isRunning).toBe(false);
  });

  it('starts from its initial messages on the first render', () => {
    const initialMessages: MastraDBMessage[] = [
      {
        id: 'stored',
        role: 'user',
        createdAt: new Date(),
        content: { format: 2, parts: [{ type: 'text', text: 'hi' }] },
      },
    ];
    const renders: string[][] = [];
    renderHook(
      () => {
        const { messages } = useChat({ agentId: 'test-agent', threadId: 'thread-a', initialMessages });
        renders.push(messages.map(({ id }) => id));
      },
      { wrapper },
    );
    expect(renders[0]).toEqual(['stored']);
  });

  it('drops a generate reply that arrives after switching threads (#33176)', async () => {
    let resolveGenerate!: (value: unknown) => void;
    generateMock.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveGenerate = resolve;
        }) as any,
    );
    const threadBMessage = {
      id: 'thread-b-message',
      role: 'user',
      createdAt: new Date(),
      content: { format: 2, parts: [{ type: 'text', text: 'on thread b' }] },
    } as any;
    const { result, rerender } = renderHook(
      ({ threadId, initialMessages }: { threadId: string; initialMessages?: any[] }) =>
        useChat({ agentId: 'test-agent', threadId, initialMessages }),
      { wrapper, initialProps: { threadId: 'thread-a' } as { threadId: string; initialMessages?: any[] } },
    );

    let send!: Promise<unknown>;
    act(() => {
      send = result.current.sendMessage({ mode: 'generate', message: 'hi', threadId: 'thread-a' });
    });
    await waitFor(() => expect(generateMock).toHaveBeenCalled());

    rerender({ threadId: 'thread-b', initialMessages: [threadBMessage] });
    await waitFor(() => expect(result.current.messages.map(m => m.id)).toEqual(['thread-b-message']));

    await act(async () => {
      resolveGenerate({
        finishReason: 'stop',
        response: {
          uiMessages: [{ id: 'old-reply', role: 'assistant', parts: [{ type: 'text', text: 'reply for a' }] }],
        },
      });
      await send;
    });

    expect(result.current.messages.map(m => m.id)).toEqual(['thread-b-message']);
    expect(result.current.isRunning).toBe(false);
  });

  it('keeps a newer generate running when an older one rejects (#33176)', async () => {
    let rejectFirst!: (error: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    generateMock
      .mockImplementationOnce(() => new Promise((_, reject) => (rejectFirst = reject)) as any)
      .mockImplementationOnce(() => new Promise(resolve => (resolveSecond = resolve)) as any);
    const { result } = renderHook(() => useChat({ agentId: 'test-agent', threadId: 'thread-a' }), { wrapper });

    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    act(() => {
      first = result.current.sendMessage({ mode: 'generate', message: 'one', threadId: 'thread-a' });
    });
    await waitFor(() => expect(generateMock).toHaveBeenCalledTimes(1));
    act(() => {
      second = result.current.sendMessage({ mode: 'generate', message: 'two', threadId: 'thread-a' });
    });
    await waitFor(() => expect(generateMock).toHaveBeenCalledTimes(2));

    const error = new Error('first failed');
    await act(async () => {
      rejectFirst(error);
      await expect(first).rejects.toBe(error);
    });
    expect(result.current.isRunning).toBe(true);

    await act(async () => {
      resolveSecond({ finishReason: 'stop', response: { uiMessages: [] } });
      await second;
    });
    expect(result.current.isRunning).toBe(false);
  });

  it('ignores a generate approval reply that a newer generate superseded (#33176)', async () => {
    generateMock.mockResolvedValueOnce({
      finishReason: 'suspended',
      suspendPayload: { toolCallId: 'tc-1', toolName: 'askUser', args: {} },
      response: { uiMessages: [] },
    });
    const { result } = renderHook(() => useChat({ agentId: 'test-agent', threadId: 'thread-a' }), { wrapper });
    await act(async () => {
      await result.current.sendMessage({ mode: 'generate', message: 'one', threadId: 'thread-a' });
    });

    let resolveApproval!: (value: unknown) => void;
    approveToolCallGenerateMock.mockImplementationOnce(
      () => new Promise(resolve => (resolveApproval = resolve)) as any,
    );
    let approval!: Promise<unknown>;
    act(() => {
      approval = result.current.approveToolCallGenerate('tc-1');
    });
    await waitFor(() => expect(approveToolCallGenerateMock).toHaveBeenCalled());

    let resolveSecond!: (value: unknown) => void;
    generateMock.mockImplementationOnce(() => new Promise(resolve => (resolveSecond = resolve)) as any);
    let second!: Promise<unknown>;
    act(() => {
      second = result.current.sendMessage({ mode: 'generate', message: 'two', threadId: 'thread-a' });
    });
    await waitFor(() => expect(generateMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveApproval({
        response: {
          uiMessages: [{ id: 'stale-approval', role: 'assistant', parts: [{ type: 'text', text: 'late' }] }],
        },
      });
      await approval;
    });
    expect(result.current.isRunning).toBe(true);
    expect(result.current.messages.map(m => m.id)).not.toContain('stale-approval');

    await act(async () => {
      resolveSecond({ finishReason: 'stop', response: { uiMessages: [] } });
      await second;
    });
    expect(result.current.isRunning).toBe(false);
  });

  it('rolls back a failed generate decline so the chat is not stuck running', async () => {
    const { result } = renderHook(() => useChat({ agentId: 'test-agent' }), { wrapper });
    const error = new Error('decline generate failed');
    generateMock.mockResolvedValueOnce({
      finishReason: 'suspended',
      suspendPayload: { toolCallId: 'tool-call-generate-2', toolName: 'askUser', args: {} },
      response: { uiMessages: [] },
    });
    declineToolCallGenerateMock.mockRejectedValueOnce(error);

    await act(async () => {
      await result.current.sendMessage({
        mode: 'generate',
        message: 'hi',
      });
    });

    let rejection: unknown;
    await act(async () => {
      try {
        await result.current.declineToolCallGenerate('tool-call-generate-2');
      } catch (caught) {
        rejection = caught;
      }
    });

    expect(rejection).toBe(error);
    expect(declineToolCallGenerateMock).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'tool-call-generate-2' }),
    );
    expect(result.current.toolCallApprovals).not.toHaveProperty('tool-call-generate-2');
    expect(result.current.isRunning).toBe(false);
  });

  it('retains the model override for network approval', async () => {
    const { result } = renderHook(() => useChat({ agentId: 'test-agent' }), { wrapper });

    await act(async () => {
      await result.current.sendMessage({
        mode: 'network',
        message: 'hi',
        model: 'google/gemini-2.5-flash',
      });
      await result.current.approveNetworkToolCall('tool', 'run-net-1');
    });

    expect(networkMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ model: 'google/gemini-2.5-flash' }),
    );
    expect(approveNetworkToolCallMock).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'google/gemini-2.5-flash' }),
    );
  });

  it('marks subscription streams idle while waiting for tool approval', async () => {
    nextSubscribeChunks = [
      {
        type: 'start',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { messageId: 'msg-approval' },
      },
      {
        type: 'tool-call',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { toolName: 'weatherTool', toolCallId: 'tool-call-approval-1', args: { city: 'London' } },
      },
      {
        type: 'tool-call-approval',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { toolName: 'weatherTool', toolCallId: 'tool-call-approval-1', args: { city: 'London' } },
      },
    ];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const lastMessage = result.current.messages.at(-1);
      const metadata = lastMessage?.content?.metadata as MastraDBMessageMetadata | undefined;
      expect(metadata?.mode).toBe('stream');
      if (metadata?.mode !== 'stream') throw new Error('expected stream metadata');
      expect(metadata.requireApprovalMetadata?.['tool-call-approval-1']).toEqual({
        toolCallId: 'tool-call-approval-1',
        toolName: 'weatherTool',
        args: { city: 'London' },
      });
    });
    expect(result.current.isRunning).toBe(false);
    expect(result.current.isAwaitingToolApproval).toBe(true);
  });

  it('reopens the thread subscription when the server ends the stream', async () => {
    keepSubscriptionOpen = false;
    nextSubscribeChunks = [];

    const { unmount } = renderHook(
      () =>
        useChat({ agentId: 'test-agent', resourceId: 'resource-1', threadId: 'thread-1', enableThreadSignals: true }),
      { wrapper },
    );

    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
    // Only the reopened subscription asks for history, to reconcile the replayed run.
    expect(subscribeToThreadMock.mock.calls[0]![0]).not.toHaveProperty('withInitialHistory');
    expect(subscribeToThreadMock.mock.calls[1]![0]).toMatchObject({ withInitialHistory: true });
    keepSubscriptionOpen = true;
    unmount();
  });

  it('keeps retrying when a reconnect request fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    keepSubscriptionOpen = false;
    nextSubscribeChunks = [];

    const { unmount } = renderHook(
      () =>
        useChat({ agentId: 'test-agent', resourceId: 'resource-1', threadId: 'thread-1', enableThreadSignals: true }),
      { wrapper },
    );

    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));
    subscribeToThreadMock
      .mockRejectedValueOnce(new Error('503 Service Unavailable'))
      .mockRejectedValueOnce(new Error('503 Service Unavailable'));
    keepSubscriptionOpen = true;

    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(4), { timeout: 6000 });
    unmount();
    consoleError.mockRestore();
  });

  const defaultSubscribe = subscribeToThreadMock.getMockImplementation()!;
  const scriptedSubscription = (chunks: Array<any>, end: 'open' | 'close' | Error) => ({
    abort: threadSubscriptionAbortMock,
    unsubscribe: threadSubscriptionUnsubscribeMock,
    processDataStream: async ({ onChunk }: { onChunk: (chunk: any) => Promise<void> | void }) => {
      for (const chunk of chunks) await onChunk(chunk);
      if (end === 'open') await new Promise(() => {});
      if (end instanceof Error) throw end;
    },
  });
  const historyFor = (activeRunId?: string) => ({
    type: 'thread-history',
    runId: '',
    from: 'AGENT',
    payload: { hasMore: false, messages: [], ...(activeRunId ? { activeRunId } : {}) },
  });

  it('backs off when every reopened stream sends history and then closes', async () => {
    subscribeToThreadMock.mockImplementation(async () => scriptedSubscription([historyFor()], 'close'));

    const { unmount } = renderHook(
      () =>
        useChat({ agentId: 'test-agent', resourceId: 'resource-1', threadId: 'thread-1', enableThreadSignals: true }),
      { wrapper },
    );

    // Backoff opens at ~0, 0.5s, 1.5s, 3.5s; resetting on history would retry every 0.5s.
    await new Promise(resolve => setTimeout(resolve, 3200));
    const calls = subscribeToThreadMock.mock.calls.length;
    unmount();
    subscribeToThreadMock.mockImplementation(defaultSubscribe);
    expect(calls).toBeLessThanOrEqual(4);
  }, 6000);

  it('starts the backoff over when the chat moves to another thread', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    subscribeToThreadMock.mockImplementation(async () => {
      throw new Error('503 Service Unavailable');
    });

    const { rerender, unmount } = renderHook(
      ({ threadId }) =>
        useChat({ agentId: 'test-agent', resourceId: 'resource-1', threadId, enableThreadSignals: true }),
      { wrapper, initialProps: { threadId: 'thread-1' } },
    );

    // Four failures on thread-1 push its next wait to 8s.
    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(4), { timeout: 5000 });
    const callsForThread2 = () =>
      subscribeToThreadMock.mock.calls.filter(([params]) => params?.threadId === 'thread-2').length;
    rerender({ threadId: 'thread-2' });
    await waitFor(() => expect(callsForThread2()).toBe(1));
    await waitFor(() => expect(callsForThread2()).toBe(2), { timeout: 1500 });
    unmount();
    subscribeToThreadMock.mockImplementation(defaultSubscribe);
    consoleError.mockRestore();
  }, 10000);

  it('hydrates messages from the thread-history chunk when withInitialHistory is set', async () => {
    keepSubscriptionOpen = true;
    nextSubscribeChunks = [
      {
        type: 'thread-history',
        runId: '',
        from: 'AGENT',
        payload: {
          hasMore: false,
          messages: [
            {
              id: 'stored-1',
              role: 'user',
              createdAt: new Date('2026-01-01T00:00:00Z'),
              threadId: 'thread-1',
              resourceId: 'resource-1',
              content: { format: 2, parts: [{ type: 'text', text: 'from storage' }] },
            },
          ],
        },
      },
    ];

    const { result, unmount } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
          withInitialHistory: { perPage: 20 },
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.messages.map(message => message.id)).toEqual(['stored-1']));
    expect(subscribeToThreadMock).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'thread-1', withInitialHistory: { perPage: 20 } }),
    );
    expect(subscribeToThreadMock).toHaveBeenCalledTimes(1);
    unmount();
  });

  describe('initialHistoryPagination (#26522)', () => {
    const historyChunk = (hasMore: boolean, messages: MastraDBMessage[] = []) => ({
      type: 'thread-history',
      runId: '',
      from: 'AGENT',
      payload: { hasMore, messages },
    });
    const storedMessage = (id: string, threadId = 'thread-1'): MastraDBMessage => ({
      id,
      role: 'user',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      threadId,
      resourceId: 'resource-1',
      content: { format: 2, parts: [{ type: 'text', text: id }] },
    });
    type Props = {
      agentId?: string;
      resourceId?: string;
      threadId?: string;
      enableThreadSignals?: boolean;
      withInitialHistory?: boolean | { perPage?: number };
    };
    const renderChat = (initialProps: Props) =>
      renderHook(
        (props: Props) =>
          useChat({
            agentId: props.agentId ?? 'test-agent',
            resourceId: 'resourceId' in props ? props.resourceId : 'resource-1',
            threadId: 'threadId' in props ? props.threadId : 'thread-1',
            enableThreadSignals: props.enableThreadSignals ?? true,
            withInitialHistory: props.withInitialHistory,
          }),
        { wrapper, initialProps },
      );

    beforeEach(() => {
      keepSubscriptionOpen = true;
    });

    it('reports hasMore: true from an empty history page', async () => {
      nextSubscribeChunks = [historyChunk(true)];
      const { result, unmount } = renderChat({ withInitialHistory: { perPage: 20 } });

      await waitFor(() => expect(result.current.initialHistoryPagination).toEqual({ hasMore: true }));
      expect(result.current.messages).toEqual([]);
      unmount();
    });

    it('reports hasMore: false from an empty history page', async () => {
      nextSubscribeChunks = [historyChunk(false)];
      const { result, unmount } = renderChat({ withInitialHistory: true });

      await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(result.current.initialHistoryPagination).toEqual({ hasMore: false }));
      unmount();
    });

    it('stays undefined while the history page is pending', async () => {
      nextSubscribeChunks = [];
      const { result, unmount } = renderChat({ withInitialHistory: { perPage: 20 } });

      await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));
      await act(async () => {});
      expect(result.current.initialHistoryPagination).toBeUndefined();
      unmount();
    });

    it('stays undefined when initial history or thread signals are disabled', async () => {
      nextSubscribeChunks = [historyChunk(true)];
      const withoutHistory = renderChat({});
      await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));
      await act(async () => {});
      expect(withoutHistory.result.current.initialHistoryPagination).toBeUndefined();
      withoutHistory.unmount();

      const withoutSignals = renderChat({ enableThreadSignals: false, withInitialHistory: true });
      await act(async () => {});
      expect(subscribeToThreadMock).toHaveBeenCalledTimes(1);
      expect(withoutSignals.result.current.initialHistoryPagination).toBeUndefined();
      withoutSignals.unmount();
    });

    it('reports a failed subscription for the open thread until the next attempt succeeds', async () => {
      const failure = Object.assign(new Error('HTTP error! status: 500'), { status: 500 });
      subscribeToThreadMock.mockRejectedValueOnce(failure);
      const { result, rerender, unmount } = renderChat({ withInitialHistory: true });

      await waitFor(() => expect(result.current.threadSubscriptionError).toBe(failure));
      expect(result.current.initialHistoryPagination).toBeUndefined();

      nextSubscribeChunks = [historyChunk(false)];
      rerender({ withInitialHistory: true, threadId: 'thread-2' });
      await waitFor(() => expect(result.current.initialHistoryPagination).toEqual({ hasMore: false }));
      expect(result.current.threadSubscriptionError).toBeUndefined();
      unmount();
    });

    it('stops retrying a failed subscription when the caller passes a new callback every render', async () => {
      const failure = Object.assign(new Error('HTTP error! status: 500'), { status: 500 });
      let attempts = 0;
      subscribeToThreadMock.mockImplementation(() => {
        attempts += 1;
        // A runaway retry loop parks here instead of exhausting the heap.
        return attempts <= 20 ? Promise.reject(failure) : new Promise(() => {});
      });
      const { result, unmount } = renderHook(
        () =>
          useChat({
            agentId: 'test-agent',
            resourceId: 'resource-1',
            threadId: 'thread-1',
            enableThreadSignals: true,
            withInitialHistory: true,
            // Studio's chat provider passes this inline, so its identity changes on every render.
            onThreadSignalsUnsupported: () => {},
          }),
        { wrapper },
      );

      try {
        await waitFor(() => expect(attempts).toBeGreaterThan(0));
        for (let round = 0; round < 5; round += 1) await act(async () => {});
        expect(attempts).toBeLessThanOrEqual(2);
        expect(result.current.threadSubscriptionError).toBe(failure);
      } finally {
        unmount();
        // Back to the shared implementation, so the rejection does not leak into later tests.
        subscribeToThreadMock.mockReset();
      }
    });

    it('uses the agent id as the default resource id', async () => {
      nextSubscribeChunks = [historyChunk(true)];
      const { result, unmount } = renderChat({ resourceId: undefined, withInitialHistory: true });

      await waitFor(() => expect(result.current.initialHistoryPagination).toEqual({ hasMore: true }));
      expect(subscribeToThreadMock).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'test-agent' }));
      unmount();
    });

    it.each<[string, Props]>([
      ['thread', { threadId: 'thread-2' }],
      ['resource', { resourceId: 'resource-2' }],
      ['agent', { agentId: 'other-agent' }],
      ['history config', { withInitialHistory: { perPage: 50 } }],
    ])('clears on a %s change and repopulates from the fresh history page', async (_label, change) => {
      const initialProps: Props = { withInitialHistory: { perPage: 20 } };
      nextSubscribeChunks = [historyChunk(true, [storedMessage('stored-1')])];
      const { result, rerender, unmount } = renderChat(initialProps);
      await waitFor(() => expect(result.current.initialHistoryPagination).toEqual({ hasMore: true }));

      // The next subscription stays pending, so nothing may describe the new scope yet.
      nextSubscribeChunks = [];
      rerender({ ...initialProps, ...change });
      await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(result.current.initialHistoryPagination).toBeUndefined();

      // Returning to the original scope must not resurrect its old page either.
      rerender(initialProps);
      await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(3));
      await act(async () => {});
      expect(result.current.initialHistoryPagination).toBeUndefined();

      nextSubscribeChunks = [historyChunk(false)];
      rerender({ ...initialProps, ...change });
      await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(4));
      await waitFor(() => expect(result.current.initialHistoryPagination).toEqual({ hasMore: false }));
      unmount();
    });

    it('clears when the subscription ends', async () => {
      keepSubscriptionOpen = false;
      nextSubscribeChunks = [historyChunk(true, [storedMessage('stored-1')])];
      const { result, unmount } = renderChat({ withInitialHistory: true });

      await waitFor(() => expect(result.current.messages.map(message => message.id)).toEqual(['stored-1']));
      await waitFor(() => expect(result.current.initialHistoryPagination).toBeUndefined());
      unmount();
    });

    it('is not affected by live chunks or manual setMessages calls', async () => {
      nextSubscribeChunks = [
        historyChunk(true, [storedMessage('stored-1')]),
        { type: 'start', runId: 'run-live', from: 'AGENT', payload: { messageId: 'live-1' } },
        { type: 'text-delta', runId: 'run-live', from: 'AGENT', payload: { id: 't1', text: 'live' } },
      ];
      const { result, unmount } = renderChat({ withInitialHistory: true });

      await waitFor(() => expect(result.current.messages.map(message => message.id)).toContain('live-1'));
      const pagination = result.current.initialHistoryPagination;
      expect(pagination).toEqual({ hasMore: true });

      act(() => result.current.setMessages([]));
      expect(result.current.initialHistoryPagination).toBe(pagination);
      unmount();
    });

    it('stays undefined when the history page omits hasMore', async () => {
      nextSubscribeChunks = [{ type: 'thread-history', runId: '', from: 'AGENT', payload: { messages: [] } }];
      const { result, unmount } = renderChat({ withInitialHistory: true });

      await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));
      await act(async () => {});
      expect(result.current.initialHistoryPagination).toBeUndefined();
      unmount();
    });

    it('clears when thread signals are turned off', async () => {
      nextSubscribeChunks = [historyChunk(true)];
      const { result, rerender, unmount } = renderChat({ withInitialHistory: true });
      await waitFor(() => expect(result.current.initialHistoryPagination).toEqual({ hasMore: true }));

      rerender({ withInitialHistory: true, enableThreadSignals: false });
      expect(result.current.initialHistoryPagination).toBeUndefined();
      unmount();
    });
  });

  it('applies a tool result that arrives right behind thread-history to the stored tool call', async () => {
    keepSubscriptionOpen = true;
    nextSubscribeChunks = [
      {
        type: 'thread-history',
        runId: '',
        from: 'AGENT',
        payload: {
          hasMore: false,
          messages: [
            {
              id: 'assistant-1',
              role: 'assistant',
              createdAt: new Date('2026-01-01T00:00:00Z'),
              threadId: 'thread-1',
              resourceId: 'resource-1',
              content: {
                format: 2,
                parts: [
                  {
                    type: 'tool-invocation',
                    toolInvocation: { state: 'call', toolCallId: 'call-1', toolName: 'lookup', args: {} },
                  },
                ],
              },
            },
          ],
        },
      },
      {
        type: 'tool-result',
        runId: 'run-1',
        from: 'AGENT',
        payload: { toolCallId: 'call-1', toolName: 'lookup', result: { ok: true } },
      },
    ];

    const { result, unmount } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
          withInitialHistory: { perPage: 20 },
        }),
      { wrapper },
    );

    const toolState = () =>
      (result.current.messages[0]?.content.parts[0] as { toolInvocation?: { state?: string } } | undefined)
        ?.toolInvocation?.state;
    await waitFor(() => expect(result.current.messages.map(message => message.id)).toEqual(['assistant-1']));
    await waitFor(() => expect(toolState()).toBe('result'));
    unmount();
  });

  it('does not show one resource thread history under another resource', async () => {
    keepSubscriptionOpen = true;
    nextSubscribeChunks = [
      {
        type: 'thread-history',
        runId: '',
        from: 'AGENT',
        payload: {
          hasMore: false,
          messages: [
            {
              id: 'resource-1-message',
              role: 'user',
              createdAt: new Date('2026-01-01T00:00:00Z'),
              threadId: 'thread-1',
              resourceId: 'resource-1',
              content: { format: 2, parts: [{ type: 'text', text: 'resource 1 only' }] },
            },
          ],
        },
      },
    ];

    const { result, rerender, unmount } = renderHook(
      ({ resourceId }: { resourceId: string }) =>
        useChat({
          agentId: 'test-agent',
          resourceId,
          threadId: 'thread-1',
          enableThreadSignals: true,
          withInitialHistory: { perPage: 20 },
        }),
      { wrapper, initialProps: { resourceId: 'resource-1' } },
    );

    await waitFor(() => expect(result.current.messages.map(message => message.id)).toEqual(['resource-1-message']));

    nextSubscribeChunks = [];
    rerender({ resourceId: 'resource-2' });

    await waitFor(() =>
      expect(subscribeToThreadMock).toHaveBeenLastCalledWith(expect.objectContaining({ resourceId: 'resource-2' })),
    );
    expect(result.current.messages.map(message => message.id)).not.toContain('resource-1-message');
    unmount();
  });

  it('sends a new message for server-side queueing while waiting for subscription tool approval', async () => {
    nextSubscribeChunks = [
      {
        type: 'start',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { messageId: 'msg-approval' },
      },
      {
        type: 'tool-call',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { toolName: 'weatherTool', toolCallId: 'tool-call-approval-1', args: { city: 'Vancouver' } },
      },
      {
        type: 'tool-call-approval',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { toolName: 'weatherTool', toolCallId: 'tool-call-approval-1', args: { city: 'Vancouver' } },
      },
    ];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isAwaitingToolApproval).toBe(true));
    sendMessageMock.mockClear();

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'paris',
        threadId: 'thread-1',
      });
    });

    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({
          metadata: expect.objectContaining({ [CLIENT_MESSAGE_ID_KEY]: expect.any(String) }),
        }),
        threadId: 'thread-1',
      }),
    );
    expect(result.current.isRunning).toBe(false);
    expect(result.current.isAwaitingToolApproval).toBe(true);
  });

  it('uses subscription-native approval while subscribed to the thread', async () => {
    nextSubscribeChunks = [
      {
        type: 'start',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { messageId: 'msg-approval' },
      },
      {
        type: 'tool-call',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { toolName: 'weatherTool', toolCallId: 'tool-call-approval-1', args: { city: 'London' } },
      },
      {
        type: 'tool-call-approval',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { toolName: 'weatherTool', toolCallId: 'tool-call-approval-1', args: { city: 'London' } },
      },
    ];
    keepSubscriptionOpen = true;

    const { result, unmount } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => {
      const lastMessage = result.current.messages.at(-1);
      const metadata = lastMessage?.content?.metadata as MastraDBMessageMetadata | undefined;
      expect(metadata?.mode).toBe('stream');
      if (metadata?.mode !== 'stream') throw new Error('expected stream metadata');
      expect(metadata.requireApprovalMetadata?.['tool-call-approval-1']).toBeDefined();
    });

    await act(async () => {
      await result.current.approveToolCall('tool-call-approval-1');
    });

    expect(sendToolApprovalMock).toHaveBeenCalledWith({
      resourceId: 'resource-1',
      threadId: 'thread-1',
      toolCallId: 'tool-call-approval-1',
      approved: true,
      requestContext: undefined,
    });
    expect(approveToolCallMock).not.toHaveBeenCalled();
    expect(approveToolCallProcessDataStreamMock).not.toHaveBeenCalled();
    expect(result.current.isAwaitingToolApproval).toBe(false);

    unmount();
  });

  it('approves a durable run that streams no start chunk', async () => {
    // Inngest durable agents emit the approval without a preceding `start`.
    nextSubscribeChunks = [
      {
        type: 'tool-call',
        runId: 'run-durable',
        from: 'AGENT',
        payload: { toolName: 'weatherTool', toolCallId: 'tool-call-approval-1', args: { city: 'London' } },
      },
      {
        type: 'tool-call-approval',
        runId: 'run-durable',
        from: 'AGENT',
        payload: { toolName: 'weatherTool', toolCallId: 'tool-call-approval-1', args: { city: 'London' } },
      },
    ];
    keepSubscriptionOpen = true;

    const { result, unmount } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isAwaitingToolApproval).toBe(true));
    expect(result.current.isRunning).toBe(false);

    await act(async () => {
      await result.current.approveToolCall('tool-call-approval-1');
    });

    expect(sendToolApprovalMock).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'thread-1', toolCallId: 'tool-call-approval-1', approved: true }),
    );
    expect(result.current.isAwaitingToolApproval).toBe(false);

    unmount();
  });

  describe('tool-call-resumed (#24280)', () => {
    const suspendedThenResumed = (suspended: string[], resumed: string[]) => [
      ...suspended.flatMap(id => [
        {
          type: 'tool-call',
          runId: 'run-resumed',
          from: 'AGENT',
          payload: { toolName: 'askUser', toolCallId: id, args: {} },
        },
        {
          type: 'tool-call-suspended',
          runId: 'run-resumed',
          from: 'AGENT',
          payload: { toolName: 'askUser', toolCallId: id, args: {}, suspendPayload: {}, resumeSchema: '' },
        },
      ]),
      ...resumed.map(id => ({
        type: 'tool-call-resumed',
        runId: 'run-resumed',
        from: 'AGENT',
        payload: { toolName: 'askUser', toolCallId: id, kind: 'suspension' },
      })),
    ];

    const render = () =>
      renderHook(
        () =>
          useChat({ agentId: 'test-agent', resourceId: 'resource-1', threadId: 'thread-1', enableThreadSignals: true }),
        { wrapper },
      );

    it('keeps awaiting while another suspension is still pending', async () => {
      nextSubscribeChunks = suspendedThenResumed(['tc-a', 'tc-b'], ['tc-a']);
      keepSubscriptionOpen = true;
      const { result, unmount } = render();
      await waitFor(() => expect(result.current.isAwaitingToolApproval).toBe(true));
      unmount();
    });

    it('clears the live awaiting flag once every suspension is resumed', async () => {
      nextSubscribeChunks = suspendedThenResumed(['tc-a', 'tc-b'], ['tc-a', 'tc-b']);
      keepSubscriptionOpen = true;
      const { result, unmount } = render();
      await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalled());
      await new Promise(r => setTimeout(r, 50));
      expect(result.current.isAwaitingToolApproval).toBe(false);
      unmount();
    });
  });

  it('keeps subscription approval pending when the server ACK fails', async () => {
    nextSubscribeChunks = [
      {
        type: 'start',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { messageId: 'msg-approval' },
      },
      {
        type: 'tool-call-approval',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { toolName: 'weatherTool', toolCallId: 'tool-call-approval-1', args: { city: 'London' } },
      },
    ];
    keepSubscriptionOpen = true;
    sendToolApprovalMock.mockRejectedValueOnce(new Error('approval failed'));

    const { result, unmount } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isAwaitingToolApproval).toBe(true));

    await expect(
      act(async () => {
        await result.current.approveToolCall('tool-call-approval-1');
      }),
    ).rejects.toThrow('approval failed');

    expect(result.current.isRunning).toBe(false);
    expect(result.current.isAwaitingToolApproval).toBe(true);

    unmount();
  });

  it('keeps remaining parallel subscription approvals clickable after approving one tool call', async () => {
    nextSubscribeChunks = [
      {
        type: 'start',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { messageId: 'msg-approval' },
      },
      {
        type: 'tool-call-approval',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { toolName: 'weatherTool', toolCallId: 'tool-call-approval-1', args: { city: 'London' } },
      },
      {
        type: 'tool-call-approval',
        runId: 'run-approval',
        from: 'AGENT',
        payload: { toolName: 'locationTool', toolCallId: 'tool-call-approval-2', args: { city: 'Paris' } },
      },
    ];
    keepSubscriptionOpen = true;

    const { result, unmount } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isAwaitingToolApproval).toBe(true));

    await act(async () => {
      await result.current.approveToolCall('tool-call-approval-1');
    });

    expect(result.current.isRunning).toBe(false);
    expect(result.current.isAwaitingToolApproval).toBe(true);

    await act(async () => {
      await result.current.approveToolCall('tool-call-approval-2');
    });

    // The last decision resumes the run, which stays running until its stream settles it (#32954).
    expect(result.current.isRunning).toBe(true);
    expect(result.current.isAwaitingToolApproval).toBe(false);

    unmount();
  });

  it('restores parallel pending approval state from initial messages', async () => {
    keepSubscriptionOpen = true;
    const initialMessages = [
      {
        id: 'msg-approval',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [],
          metadata: {
            mode: 'stream',
            requireApprovalMetadata: {
              weatherTool: {
                runId: 'run-approval',
                toolCallId: 'tool-call-approval-1',
                toolName: 'weatherTool',
                args: {},
              },
              locationTool: {
                runId: 'run-approval',
                toolCallId: 'tool-call-approval-2',
                toolName: 'locationTool',
                args: {},
              },
            },
          },
        },
      },
    ] satisfies MastraDBMessage[];

    const { result, unmount } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          initialMessages,
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));
    expect(result.current.isAwaitingToolApproval).toBe(true);

    await act(async () => {
      await result.current.approveToolCall('tool-call-approval-1');
    });

    expect(result.current.isRunning).toBe(false);
    expect(result.current.isAwaitingToolApproval).toBe(true);

    await act(async () => {
      await result.current.approveToolCall('tool-call-approval-2');
    });

    expect(result.current.isRunning).toBe(true);
    expect(result.current.isAwaitingToolApproval).toBe(false);

    unmount();
  });

  it('converts persisted pendingToolApprovals into requireApprovalMetadata on initial load', async () => {
    const initialMessages = [
      {
        id: 'msg-reload-approval',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [],
          metadata: {
            pendingToolApprovals: {
              'tool-call-reload-1': {
                runId: 'run-reload',
                toolCallId: 'tool-call-reload-1',
                toolName: 'weatherTool',
                args: { city: 'London' },
              },
            },
          },
        },
      },
    ] satisfies MastraDBMessage[];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          initialMessages,
        }),
      { wrapper },
    );

    await waitFor(() => {
      const lastMessage = result.current.messages.at(-1);
      const metadata = lastMessage?.content?.metadata as MastraDBMessageMetadata | undefined;
      expect(metadata?.mode).toBe('stream');
      expect(metadata?.requireApprovalMetadata?.['tool-call-reload-1']).toEqual({
        runId: 'run-reload',
        toolCallId: 'tool-call-reload-1',
        toolName: 'weatherTool',
        args: { city: 'London' },
      });
    });
    expect(result.current.isAwaitingToolApproval).toBe(true);
  });

  it('drops already-completed pendingToolApprovals from requireApprovalMetadata on initial load', async () => {
    const initialMessages = [
      {
        id: 'msg-reload-completed',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                state: 'result',
                toolCallId: 'tool-call-done',
                toolName: 'weatherTool',
                args: { city: 'London' },
                result: { temperature: 20 },
              },
            },
          ],
          metadata: {
            pendingToolApprovals: {
              'tool-call-done': {
                runId: 'run-reload',
                toolCallId: 'tool-call-done',
                toolName: 'weatherTool',
                args: { city: 'London' },
              },
            },
          },
        },
      },
    ] satisfies MastraDBMessage[];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          initialMessages,
        }),
      { wrapper },
    );

    await waitFor(() => {
      const lastMessage = result.current.messages.at(-1);
      const metadata = lastMessage?.content?.metadata as MastraDBMessageMetadata | undefined;
      expect(metadata?.mode).toBe('stream');
      expect(metadata?.requireApprovalMetadata).toBeUndefined();
    });
    expect(result.current.isAwaitingToolApproval).toBe(false);
  });

  it('filters suppressed completion messages out of initial load', async () => {
    const initialMessages = [
      {
        id: 'msg-visible',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [{ type: 'text', text: 'hello' }],
          metadata: { mode: 'stream' },
        },
      },
      {
        id: 'msg-suppressed',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [{ type: 'text', text: 'suppressed feedback' }],
          metadata: {
            mode: 'stream',
            completionResult: { suppressFeedback: true },
          },
        },
      },
    ] satisfies MastraDBMessage[];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          initialMessages,
        }),
      { wrapper },
    );

    await waitFor(() => {
      expect(result.current.messages.map(message => message.id)).toEqual(['msg-visible']);
    });
  });

  it('strips transient pending status from initial messages on reload', async () => {
    const initialMessages = [
      {
        id: 'msg-was-pending',
        role: 'user',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [{ type: 'text', text: 'hello' }],
          metadata: {
            mode: 'stream',
            status: 'pending',
            [CLIENT_MESSAGE_ID_KEY]: 'client-msg-leftover',
          },
        },
      },
    ] satisfies MastraDBMessage[];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          initialMessages,
        }),
      { wrapper },
    );

    await waitFor(() => {
      const lastMessage = result.current.messages.at(-1);
      const metadata = lastMessage?.content?.metadata as MastraDBMessageMetadata | undefined;
      expect(metadata?.status).toBeUndefined();
      expect(metadata?.[CLIENT_MESSAGE_ID_KEY]).toBeUndefined();
    });
    expect(result.current.messages.map(message => message.id)).toEqual(['msg-was-pending']);
  });

  it('strips a leftover clientMessageId even when the reloaded message is not pending', async () => {
    // The correlation key is sent to the server with the message and can be
    // persisted, so a reloaded (non-pending) message may still carry it. It must
    // never survive into rendered state; the row key falls back to the stable id.
    const initialMessages = [
      {
        id: 'msg-confirmed',
        role: 'user',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [{ type: 'text', text: 'hello' }],
          metadata: {
            mode: 'stream',
            [CLIENT_MESSAGE_ID_KEY]: 'client-msg-leftover',
          },
        },
      },
    ] satisfies MastraDBMessage[];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          initialMessages,
        }),
      { wrapper },
    );

    await waitFor(() => {
      const lastMessage = result.current.messages.at(-1);
      const metadata = lastMessage?.content?.metadata as MastraDBMessageMetadata | undefined;
      expect(metadata?.[CLIENT_MESSAGE_ID_KEY]).toBeUndefined();
    });
    expect(result.current.messages.map(message => message.id)).toEqual(['msg-confirmed']);
  });

  it('unsubscribes without aborting when thread signals are disabled after subscribing', async () => {
    keepSubscriptionOpen = true;
    const { rerender } = renderHook(
      ({ enableThreadSignals }: { enableThreadSignals: boolean }) =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals,
        }),
      { wrapper, initialProps: { enableThreadSignals: true } },
    );

    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));

    act(() => {
      rerender({ enableThreadSignals: false });
    });

    await waitFor(() => expect(threadSubscriptionUnsubscribeMock).toHaveBeenCalledTimes(1));
    expect(threadSubscriptionAbortMock).not.toHaveBeenCalled();
  });

  it('falls back to the subscription AbortController when unsubscribe is unavailable', async () => {
    keepSubscriptionOpen = true;
    omitThreadSubscriptionUnsubscribe = true;
    const { rerender } = renderHook(
      ({ enableThreadSignals }: { enableThreadSignals: boolean }) =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals,
        }),
      { wrapper, initialProps: { enableThreadSignals: true } },
    );

    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));
    const subscriptionSignal = constructedClientOptions.find(options => options.abortSignal)
      ?.abortSignal as AbortSignal;
    expect(subscriptionSignal.aborted).toBe(false);

    act(() => {
      rerender({ enableThreadSignals: false });
    });

    await waitFor(() => expect(subscriptionSignal.aborted).toBe(true));
    expect(threadSubscriptionUnsubscribeMock).not.toHaveBeenCalled();
    expect(threadSubscriptionAbortMock).not.toHaveBeenCalled();
  });

  it('aborts and unsubscribes on explicit cancel', async () => {
    keepSubscriptionOpen = true;
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));

    act(() => {
      result.current.cancelRun();
    });

    expect(threadSubscriptionAbortMock).toHaveBeenCalledTimes(1);
    expect(threadSubscriptionUnsubscribeMock).toHaveBeenCalledTimes(1);
  });

  it('stays running until the server acknowledges a cancel (#33192)', async () => {
    keepSubscriptionOpen = true;
    nextSubscribeChunks = [{ type: 'start', runId: 'run-1', from: 'AGENT', payload: {} }];
    let acknowledge!: (value: unknown) => void;
    abortThreadMock.mockImplementationOnce(() => new Promise(resolve => (acknowledge = resolve)));
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isRunning).toBe(true));

    let cancelled!: Promise<unknown>;
    act(() => {
      cancelled = result.current.cancelRun() as Promise<unknown>;
    });
    await waitFor(() => expect(abortThreadMock).toHaveBeenCalledTimes(1));
    expect(abortThreadMock.mock.calls[0]![0]).toMatchObject({ threadId: 'thread-1', expectedRunId: 'run-1' });
    expect(result.current.isRunning).toBe(true);
    expect(threadSubscriptionUnsubscribeMock).not.toHaveBeenCalled();

    await act(async () => {
      acknowledge({ aborted: true });
      await cancelled;
    });
    expect(result.current.isRunning).toBe(false);
    expect(threadSubscriptionUnsubscribeMock).toHaveBeenCalledTimes(1);
  });

  it('keeps observing the run when the abort is never acknowledged (#33192)', async () => {
    keepSubscriptionOpen = true;
    nextSubscribeChunks = [{ type: 'start', runId: 'run-1', from: 'AGENT', payload: {} }];
    abortThreadMock.mockImplementationOnce(async () => {
      throw Object.assign(new Error('server unavailable'), { status: 500 });
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isRunning).toBe(true));

    let cancelled!: Promise<unknown>;
    act(() => {
      cancelled = result.current.cancelRun() as Promise<unknown>;
    });
    await act(async () => {
      await cancelled.catch(() => {});
    });
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(result.current.isRunning).toBe(true);
    expect(threadSubscriptionUnsubscribeMock).not.toHaveBeenCalled();

    await act(async () => {
      await emitLateSubscriptionChunk!({ type: 'finish', runId: 'run-1', from: 'AGENT', payload: {} });
    });
    await waitFor(() => expect(result.current.isRunning).toBe(false));
    consoleError.mockRestore();
  });

  it('leaves a send made while a cancel is pending running when the ack arrives (#33192)', async () => {
    keepSubscriptionOpen = true;
    nextSubscribeChunks = [{ type: 'start', runId: 'run-1', from: 'AGENT', payload: {} }];
    let acknowledge!: (value: unknown) => void;
    abortThreadMock.mockImplementationOnce(() => new Promise(resolve => (acknowledge = resolve)));
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isRunning).toBe(true));

    let cancelled!: Promise<unknown>;
    act(() => {
      cancelled = result.current.cancelRun() as Promise<unknown>;
    });
    await waitFor(() => expect(abortThreadMock).toHaveBeenCalledTimes(1));
    // The new send's acceptance (which carries its run ID) is still in flight, as on a slow network.
    sendMessageMock.mockImplementationOnce(() => new Promise(() => {}));
    act(() => {
      void result.current.sendMessage({ message: 'next', threadId: 'thread-1' });
    });
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalledTimes(1));

    await act(async () => {
      acknowledge({ aborted: true });
      await cancelled;
    });
    // The ack belongs to the cancelled run: the newer send keeps its live thread subscription.
    expect(threadSubscriptionAbortMock).not.toHaveBeenCalled();
    expect(threadSubscriptionUnsubscribeMock).not.toHaveBeenCalled();
  });

  // Regression test for https://github.com/mastra-ai/mastra/issues/18768:
  // an aborted mount-time subscribe used to stay cached (so no send ever
  // retried the subscribe fetch) and the rejection escaped stream() uncaught,
  // leaving isRunning stuck true until a full reload.
  it('retries an aborted thread subscription on send and never leaves isRunning stuck', async () => {
    const abortError = Object.assign(new Error('signal is aborted without reason'), { name: 'AbortError' });
    // Reject both the mount-time subscribe AND the send-time retry so we
    // exercise the retry and the isRunning cleanup on failure.
    subscribeToThreadMock.mockRejectedValueOnce(abortError).mockRejectedValueOnce(abortError);

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    // Mount-time subscription attempt fails and is swallowed (isAbortError).
    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));
    expect(result.current.isRunning).toBe(false);

    let sendError: unknown;
    await act(async () => {
      try {
        await result.current.sendMessage({ mode: 'stream', message: 'hello', threadId: 'thread-1' });
      } catch (error) {
        sendError = error;
      }
    });

    // The send path released the dead cached rejection and retried the
    // subscribe fetch instead of re-awaiting the stale promise.
    expect(subscribeToThreadMock).toHaveBeenCalledTimes(2);
    expect((sendError as Error | undefined)?.name).toBe('AbortError');
    expect(result.current.isRunning).toBe(false);
    expect(result.current.messages.filter(m => m.role === 'user')).toEqual([]);
  });

  it('resets isRunning when the signal send request itself fails', async () => {
    sendMessageMock.mockRejectedValueOnce(new Error('network down'));

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));

    let sendError: unknown;
    await act(async () => {
      try {
        await result.current.sendMessage({ mode: 'stream', message: 'hello', threadId: 'thread-1' });
      } catch (error) {
        sendError = error;
      }
    });

    expect((sendError as Error | undefined)?.message).toBe('network down');
    expect(result.current.isRunning).toBe(false);
    // The optimistic pending bubble is dropped since the server never accepted it (#26831).
    expect(result.current.messages.filter(m => m.role === 'user')).toEqual([]);
  });

  it('keeps earlier messages and allows a clean retry after a failed signal send', async () => {
    const { result } = renderHook(
      () =>
        useChat({ agentId: 'test-agent', resourceId: 'resource-1', threadId: 'thread-1', enableThreadSignals: true }),
      { wrapper },
    );
    await waitFor(() => expect(subscribeToThreadMock).toHaveBeenCalledTimes(1));

    // An earlier send succeeds and its pending bubble stays in place.
    await act(async () => {
      await result.current.sendMessage({ mode: 'stream', message: 'first message', threadId: 'thread-1' });
    });

    sendMessageMock.mockRejectedValueOnce(new Error('network down'));
    await act(async () => {
      await result.current.sendMessage({ mode: 'stream', message: 'retry me', threadId: 'thread-1' }).catch(() => {});
    });
    await act(async () => {
      await result.current.sendMessage({ mode: 'stream', message: 'retry me', threadId: 'thread-1' });
    });

    const users = result.current.messages.filter(m => m.role === 'user');
    expect(users).toHaveLength(2);
    expect(JSON.stringify(users[0]!.content)).toContain('first message');
    expect(JSON.stringify(users[1]!.content)).toContain('retry me');
    expect(users.every(m => m.content.metadata?.status === 'pending')).toBe(true);
  });

  it('uses the legacy stream path when thread signals are explicitly disabled', async () => {
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: false,
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'hi',
        threadId: 'thread-1',
      });
    });

    expect(subscribeToThreadMock).not.toHaveBeenCalled();
    expect(sendSignalMock).not.toHaveBeenCalled();
    expect(streamMock).toHaveBeenCalledTimes(1);
  });

  it('keeps hook-prop clientTools on sendMessage when threadId is provided', async () => {
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          clientTools,
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'hi',
        threadId: 'thread-1',
      });
    });

    expect(subscribeToThreadMock).toHaveBeenCalled();
    const subscribeCalls = subscribeToThreadMock.mock.calls as unknown as Array<[any]>;
    const params = subscribeCalls[0]?.[0];
    expect(params).toEqual({ resourceId: 'resource-1', threadId: 'thread-1', withRunStatus: true });
    const messageCalls = sendMessageMock.mock.calls as unknown as Array<[any]>;
    expect(messageCalls[0]?.[0].ifIdle.streamOptions.clientTools).toBe(clientTools);
  });

  it('passes clientToolsResolver to sendMessage ifIdle.streamOptions', async () => {
    const clientToolsResolver = vi.fn(() => clientTools);
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'hi',
        threadId: 'thread-1',
        clientToolsResolver,
      });
    });

    const messageCalls = sendMessageMock.mock.calls as unknown as Array<[any]>;
    expect(messageCalls[0]?.[0].ifIdle.streamOptions.clientToolsResolver).toBe(clientToolsResolver);
  });

  it('keeps per-send clientTools and continuation options on sendMessage', async () => {
    keepSubscriptionOpen = true;
    const perSendClientTools = {
      testTool: {
        id: 'testTool',
        description: 'per-send tool',
        execute: vi.fn(),
      },
    };
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          clientTools,
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'first',
        threadId: 'thread-1',
        modelSettings: {
          maxSteps: 3,
          instructions: 'use the hook tool',
          system: 'current hook state',
        },
        requestContext: { userId: 'user-123' } as any,
      });
    });

    const subscribeCalls = subscribeToThreadMock.mock.calls as unknown as Array<[any]>;
    const subscribeParams = subscribeCalls[0]?.[0];
    expect(subscribeParams).toEqual({ resourceId: 'resource-1', threadId: 'thread-1', withRunStatus: true });

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'second',
        threadId: 'thread-1',
        clientTools: perSendClientTools,
        modelSettings: {
          maxSteps: 5,
          instructions: 'use the per-send tool',
          system: 'current per-send state',
          temperature: 0.2,
        },
        requestContext: { userId: 'user-456' } as any,
      });
    });

    expect(subscribeToThreadMock).toHaveBeenCalledTimes(1);
    expect(subscribeParams).toEqual({ resourceId: 'resource-1', threadId: 'thread-1', withRunStatus: true });

    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    const messageCalls = sendMessageMock.mock.calls as unknown as Array<[any]>;
    expect(messageCalls[0]?.[0].ifIdle.streamOptions).toEqual(
      expect.objectContaining({
        maxSteps: 3,
        instructions: 'use the hook tool',
        system: 'current hook state',
        requestContext: { userId: 'user-123' },
        clientTools,
      }),
    );
    expect(messageCalls[1]?.[0].ifIdle.streamOptions).toEqual(
      expect.objectContaining({
        maxSteps: 5,
        instructions: 'use the per-send tool',
        system: 'current per-send state',
        requestContext: { userId: 'user-456' },
        clientTools: perSendClientTools,
      }),
    );
    expect(streamMock).not.toHaveBeenCalled();
  });

  it('forwards hook-prop clientTools through the legacy stream (untilIdle) path when no threadId is set', async () => {
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          clientTools,
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'hi',
      });
    });

    expect(streamMock).toHaveBeenCalledTimes(1);
    const calls = streamMock.mock.calls as unknown as Array<[unknown, { clientTools: unknown }]>;
    expect(calls[0]?.[1].clientTools).toBe(clientTools);
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(sendSignalMock).not.toHaveBeenCalled();
  });

  it('accumulates approveNetworkToolCall chunks into messages and forwards onNetworkChunk', async () => {
    const onNetworkChunk = vi.fn();
    nextApproveNetworkChunks = [
      toolExecutionStartChunk('sendEmail', 'tc-approval'),
      toolExecutionEndChunk('tc-approval', 'sent'),
    ];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({ mode: 'network', message: 'approve it', onNetworkChunk });
    });
    onNetworkChunk.mockClear();

    await act(async () => {
      await result.current.approveNetworkToolCall('sendEmail', 'run-net-1');
    });

    await waitFor(() => expect(result.current.messages.length).toBeGreaterThanOrEqual(2));
    expect(onNetworkChunk).toHaveBeenCalledTimes(2);
    const message = result.current.messages[result.current.messages.length - 1];
    expect(message.role).toBe('assistant');
    expect(message.content.format).toBe(2);
    expect(message.content.metadata?.mode).toBe('network');
    const part = message.content.parts[0] as Record<string, unknown>;
    expect(part.type).toBe('dynamic-tool');
    expect(part.toolName).toBe('sendEmail');
    expect(part.state).toBe('output-available');
    expect(part.output).toBe('sent');
  });

  it('accumulates declineNetworkToolCall chunks into messages and forwards onNetworkChunk', async () => {
    const onNetworkChunk = vi.fn();
    nextDeclineNetworkChunks = [
      toolExecutionStartChunk('askHuman', 'tc-decline'),
      toolExecutionEndChunk('tc-decline', { declined: true }),
    ];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({ mode: 'network', message: 'decline it', onNetworkChunk });
    });
    onNetworkChunk.mockClear();

    await act(async () => {
      await result.current.declineNetworkToolCall('askHuman', 'run-net-1');
    });

    await waitFor(() => expect(result.current.messages.length).toBeGreaterThanOrEqual(2));
    expect(onNetworkChunk).toHaveBeenCalledTimes(2);
    const message = result.current.messages[result.current.messages.length - 1];
    expect(message.role).toBe('assistant');
    expect(message.content.format).toBe(2);
    expect(message.content.metadata?.mode).toBe('network');
    const part = message.content.parts[0] as Record<string, unknown>;
    expect(part.type).toBe('dynamic-tool');
    expect(part.toolName).toBe('askHuman');
    expect(part.state).toBe('output-available');
    expect(part.output).toEqual({ declined: true });
  });

  // #33072: a rejected network approval left the optimistic decision in place and isRunning stuck true,
  // so the approval buttons stayed hidden and the user could not retry.
  it('rolls back a failed network approval so the user can retry', async () => {
    const { result } = renderHook(() => useChat({ agentId: 'test-agent' }), { wrapper });

    await act(async () => {
      await result.current.sendMessage({ mode: 'network', message: 'approve it' });
    });

    let rejectApproval: (error: Error) => void = () => {};
    approveNetworkToolCallMock.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectApproval = reject;
        }),
    );

    let approval!: Promise<void>;
    act(() => {
      approval = result.current.approveNetworkToolCall('sendEmail', 'run-net-1');
    });

    await waitFor(() => expect(result.current.isRunning).toBe(true));
    expect(result.current.networkToolCallApprovals['run-net-1-sendEmail']).toEqual({ status: 'approved' });

    let rejection: unknown;
    await act(async () => {
      rejectApproval(new Error('approve network failed'));
      rejection = await approval.catch(error => error);
    });

    expect(rejection).toEqual(new Error('approve network failed'));
    expect(result.current.networkToolCallApprovals).not.toHaveProperty('run-net-1-sendEmail');
    expect(result.current.isRunning).toBe(false);
  });

  it('rolls back a failed network decline so the user can retry', async () => {
    const { result } = renderHook(() => useChat({ agentId: 'test-agent' }), { wrapper });

    await act(async () => {
      await result.current.sendMessage({ mode: 'network', message: 'decline it' });
    });

    declineNetworkToolCallMock.mockRejectedValueOnce(new Error('decline network failed'));

    let rejection: unknown;
    await act(async () => {
      rejection = await result.current.declineNetworkToolCall('askHuman').catch(error => error);
    });

    expect(rejection).toEqual(new Error('decline network failed'));
    expect(result.current.networkToolCallApprovals).not.toHaveProperty('askHuman');
    expect(result.current.isRunning).toBe(false);
  });

  it('associates active network messages with their execution until completion', async () => {
    let complete = () => {};
    const gate = new Promise<void>(resolve => {
      complete = resolve;
    });
    let respond = () => {};
    const responseGate = new Promise<void>(resolve => {
      respond = resolve;
    });
    networkMock.mockImplementationOnce(async () => {
      await responseGate;
      return {
        processDataStream: async ({ onChunk }) => {
          await onChunk(toolExecutionStartChunk('lookupWeather', 'network-tool'));
          await gate;
        },
      };
    });
    const { result } = renderHook(() => useChat({ agentId: 'test-agent' }), { wrapper });
    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = result.current.sendMessage({ mode: 'network', message: 'Check weather' });
    });
    expect(result.current.isRunning).toBe(true);
    expect(result.current.activeRunId).toEqual(expect.any(String));
    const pendingRunId = result.current.activeRunId;
    expect(result.current.messages.some(message => message.role === 'assistant')).toBe(false);
    await act(async () => {
      respond();
    });
    expect(result.current.activeRunId).toBe(pendingRunId);
    const assistant = result.current.messages.find(message => message.role === 'assistant');
    expect(assistant?.content.metadata?.runId).toBe(result.current.activeRunId);
    await act(async () => {
      complete();
      await sending;
    });
    expect(result.current.activeRunId).toBeUndefined();
  });

  it('seeds the user message exactly once when sendMessage uses network mode', async () => {
    nextNetworkChunks = [
      toolExecutionStartChunk('lookupWeather', 'tc-net-dedupe'),
      toolExecutionEndChunk('tc-net-dedupe', 'sunny'),
    ];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({ mode: 'network', message: 'what is the weather' });
    });

    const userMessages = result.current.messages.filter(m => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    const firstUserPart = userMessages[0]?.content.parts[0] as Record<string, unknown>;
    expect(firstUserPart.type).toBe('text');
    expect(firstUserPart.text).toBe('what is the weather');
  });
});

describe('useChat optimistic pending user message', () => {
  beforeEach(() => {
    sendMessageMock.mockClear();
    streamMock.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('appends a pending user message on the signal path', async () => {
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({ mode: 'stream', message: 'hello', threadId: 'thread-1' });
    });

    const userMessages = result.current.messages.filter(m => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    const metadata = userMessages[0]?.content.metadata as MastraDBMessageMetadata | undefined;
    expect(metadata?.status).toBe('pending');
    expect(metadata?.mode).toBe('stream');

    const optimisticMessageId = userMessages[0]?.id;
    expect(optimisticMessageId).toMatch(/^client-set-/);

    // The optimistic bubble carries the same client-set id as its correlation id...
    const clientMessageId = metadata?.[CLIENT_MESSAGE_ID_KEY];
    expect(clientMessageId).toBe(optimisticMessageId);

    // ...and the same id is sent to the server in the outgoing message metadata
    // so the echo can reconcile the pending bubble.
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    const sendArgs = sendMessageMock.mock.calls[0]?.[0] as
      | { message?: { metadata?: Record<string, unknown> } }
      | undefined;
    expect(sendArgs?.message?.metadata?.[CLIENT_MESSAGE_ID_KEY]).toBe(optimisticMessageId);
  });

  it('keeps the correlation id the caller passes, so a message it already shows keeps its key', async () => {
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'hello',
        threadId: 'thread-1',
        clientMessageId: 'local-1',
      });
    });

    const pending = result.current.messages.find(m => m.role === 'user');
    expect(pending?.content.metadata?.[CLIENT_MESSAGE_ID_KEY]).toBe('local-1');
    expect(sendMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({
          metadata: expect.objectContaining({ [CLIENT_MESSAGE_ID_KEY]: 'local-1' }),
        }),
      }),
    );
  });

  it('merges a multi-message send (text + attachment) into a single pending bubble', async () => {
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({
        mode: 'stream',
        message: 'look at this',
        threadId: 'thread-1',
        coreUserMessages: [
          { role: 'user', content: [{ type: 'image', image: 'https://example.com/cat.png', mimeType: 'image/png' }] },
        ],
      });
    });

    // The whole user turn (text + attachment) renders as one bubble, matching
    // how memory/reload resolves the persisted multi-part user message. The
    // single bubble carries the correlation id and pending status so the server
    // echo reconciles the whole turn.
    const userMessages = result.current.messages.filter(m => m.role === 'user');
    expect(userMessages).toHaveLength(1);

    const parts = userMessages[0]?.content.parts ?? [];
    expect(parts.map(p => p.type)).toEqual(['text', 'file']);
    expect(parts[0]).toMatchObject({ type: 'text', text: 'look at this' });
    expect(parts[1]).toMatchObject({ type: 'file', data: 'https://example.com/cat.png' });

    const metadata = userMessages[0]?.content.metadata as MastraDBMessageMetadata | undefined;
    expect(metadata?.status).toBe('pending');
    expect(userMessages[0]?.id).toMatch(/^client-set-/);
    expect(metadata?.[CLIENT_MESSAGE_ID_KEY]).toBe(userMessages[0]?.id);
  });

  it('keys two sequential sends as independent pending messages', async () => {
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({ mode: 'stream', message: 'first', threadId: 'thread-1' });
    });
    await act(async () => {
      await result.current.sendMessage({ mode: 'stream', message: 'second', threadId: 'thread-1' });
    });

    const userMessages = result.current.messages.filter(m => m.role === 'user');
    expect(userMessages).toHaveLength(2);
    expect(new Set(userMessages.map(m => m.id)).size).toBe(2);
    for (const message of userMessages) {
      expect(message.id).toMatch(/^client-set-/);
      const metadata = message.content.metadata as MastraDBMessageMetadata | undefined;
      expect(metadata?.status).toBe('pending');
      expect(metadata?.[CLIENT_MESSAGE_ID_KEY]).toBe(message.id);
    }
  });

  it('shows a first message once when its history snapshot lands before the thread echo', async () => {
    const echo = Promise.withResolvers<unknown>();
    subscribeToThreadMock.mockImplementationOnce(async () => ({
      abort: threadSubscriptionAbortMock,
      unsubscribe: threadSubscriptionUnsubscribeMock,
      processDataStream: async ({ onChunk }: { onChunk: (chunk: unknown) => Promise<void> | void }) => {
        await onChunk(await echo.promise);
        await Promise.withResolvers<never>().promise;
      },
    }));
    const noHistory: MastraDBMessage[] = [];
    const { result, rerender } = renderHook(
      ({ initialMessages }: { initialMessages: MastraDBMessage[] }) =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          initialMessages,
          enableThreadSignals: true,
        }),
      { wrapper, initialProps: { initialMessages: noHistory } },
    );

    await act(async () => {
      await result.current.sendMessage({ mode: 'stream', message: 'hello', threadId: 'thread-1' });
    });
    const clientMessageId = result.current.messages[0]?.id;

    const persistedSignal: MastraDBMessage = {
      id: 'sig-1',
      role: 'signal',
      type: 'user',
      createdAt: new Date(),
      threadId: 'thread-1',
      resourceId: 'resource-1',
      content: {
        format: 2,
        parts: [{ type: 'text', text: 'hello' }],
        metadata: { signal: { id: 'sig-1', type: 'user', tagName: 'user', metadata: { clientMessageId } } },
      },
    };
    rerender({ initialMessages: [persistedSignal] });

    expect(result.current.messages.map(message => message.id)).toEqual(['sig-1']);
    expect(result.current.messages[0]?.content.metadata?.[CLIENT_MESSAGE_ID_KEY]).toBe(clientMessageId);

    await act(async () => {
      echo.resolve({
        type: 'data-user-message',
        runId: 'run-1',
        data: { id: 'sig-1', type: 'user', contents: 'hello', metadata: { clientMessageId } },
      });
      await echo.promise;
    });

    expect(result.current.messages.map(message => message.id)).toEqual(['sig-1']);
  });

  it('does not mark the user message pending on the legacy stream path', async () => {
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
        }),
      { wrapper },
    );

    await act(async () => {
      await result.current.sendMessage({ mode: 'stream', message: 'hello', threadId: 'thread-1' });
    });

    const userMessages = result.current.messages.filter(m => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    const metadata = userMessages[0]?.content.metadata as MastraDBMessageMetadata | undefined;
    expect(metadata?.status).toBeUndefined();
    expect(metadata?.[CLIENT_MESSAGE_ID_KEY]).toBeUndefined();
  });
});

describe('useChat task state', () => {
  beforeEach(() => {
    sendSignalMock.mockClear();
    sendMessageMock.mockClear();
    streamMock.mockClear();
    subscribeToThreadMock.mockClear();
    threadSubscriptionAbortMock.mockClear();
    threadSubscriptionUnsubscribeMock.mockClear();
    nextSubscribeChunks = [];
    keepSubscriptionOpen = false;
    omitThreadSubscriptionUnsubscribe = false;
  });

  const firstTask: TaskItem = {
    id: 'task-plan-menu',
    content: 'Plan menu',
    status: 'in_progress',
    activeForm: 'Planning menu',
  };
  const secondTask: TaskItem = {
    id: 'task-shop',
    content: 'Create shopping list',
    status: 'pending',
    activeForm: 'Creating shopping list',
  };

  const taskSignalChunk = (tasks: TaskItem[], tagName = 'current-task-list') => ({
    type: 'data-signal',
    runId: 'run-tasks',
    from: 'AGENT',
    data: {
      id: 'tasks',
      type: 'state',
      tagName,
      metadata: { value: { tasks } },
    },
  });

  it('returns an empty tasks array initially', () => {
    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
        }),
      { wrapper },
    );

    expect(result.current.tasks).toEqual([]);
  });

  it('updates tasks when a data-signal snapshot chunk arrives', async () => {
    nextSubscribeChunks = [taskSignalChunk([firstTask])];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.tasks).toEqual([firstTask]));
  });

  it('updates tasks when a data-signal delta chunk arrives', async () => {
    const updatedFirstTask = { ...firstTask, status: 'completed' as const, activeForm: 'Planning menu' };
    nextSubscribeChunks = [
      taskSignalChunk([firstTask]),
      taskSignalChunk([updatedFirstTask, secondTask], 'task-list-update'),
    ];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.tasks).toEqual([updatedFirstTask, secondTask]));
  });

  it('updates tasks when a task tool-result chunk arrives', async () => {
    nextSubscribeChunks = [
      {
        type: 'tool-result',
        runId: 'run-tasks',
        from: 'AGENT',
        payload: {
          toolCallId: 'tool-call-task-write',
          toolName: 'task_write',
          result: { tasks: [firstTask, secondTask] },
        },
      },
    ];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.tasks).toEqual([firstTask, secondTask]));
  });

  it('clears tasks when task_write emits an empty task list', async () => {
    nextSubscribeChunks = [taskSignalChunk([firstTask]), taskSignalChunk([])];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          enableThreadSignals: true,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.tasks).toEqual([]));
  });

  it('seeds tasks from initialMessages on thread load', () => {
    const initialMessages: MastraDBMessage[] = [
      {
        id: 'msg-task-signal',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [
            {
              type: 'data-signal',
              data: {
                id: 'tasks',
                type: 'state',
                tagName: 'current-task-list',
                metadata: { value: { tasks: [firstTask] } },
              },
            },
          ],
        },
      },
    ];

    const { result } = renderHook(
      () =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          initialMessages,
        }),
      { wrapper },
    );

    expect(result.current.tasks).toEqual([firstTask]);
  });

  it('resets tasks when initialMessages changes', () => {
    const initialMessages: MastraDBMessage[] = [
      {
        id: 'msg-task-signal',
        role: 'assistant',
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [
            {
              type: 'data-signal',
              data: {
                id: 'tasks',
                type: 'state',
                tagName: 'current-task-list',
                metadata: { value: { tasks: [firstTask] } },
              },
            },
          ],
        },
      },
    ];

    const { result, rerender } = renderHook(
      ({ messages }) =>
        useChat({
          agentId: 'test-agent',
          resourceId: 'resource-1',
          threadId: 'thread-1',
          initialMessages: messages,
        }),
      { wrapper, initialProps: { messages: initialMessages } },
    );

    expect(result.current.tasks).toEqual([firstTask]);

    rerender({ messages: [] });

    expect(result.current.tasks).toEqual([]);
  });
});
