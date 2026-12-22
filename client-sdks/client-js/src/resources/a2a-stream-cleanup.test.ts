import type { MessageSendParams } from '@mastra/core/a2a/client';
import { SendMessageRequest, SubscribeToTaskRequest } from '@mastra/core/a2a/v1';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MastraClientError } from '../types';
import { A2A, A2AV1 } from './a2a';

const baseUrl = 'http://a2a.test';
const legacy = new A2A({ baseUrl }, 'test-agent');
const v1 = new A2AV1({ baseUrl }, 'test-agent');

const legacyMessageParams: MessageSendParams = {
  message: {
    messageId: 'message-1',
    kind: 'message',
    role: 'user',
    parts: [{ kind: 'text', text: 'Hello' }],
  },
};
const v1MessageParams = { message: { messageId: 'message-1', role: 'ROLE_USER', parts: [{ text: 'Hello' }] } };
const legacyEvent = { kind: 'task', id: 'task-1', status: { state: 'submitted' } };
const v1Event = { task: { id: 'task-1', contextId: 'context-1' } };
const rpcError = { code: -32001, message: 'Task not found' };

type StreamFactory = () => AsyncGenerator<unknown, void, undefined>;

const streamMethods: Array<{
  name: string;
  wireMethod: string;
  event: unknown;
  invoke: StreamFactory;
}> = [
  {
    name: 'A2A.sendMessageStream',
    wireMethod: 'message/stream',
    event: legacyEvent,
    invoke: () => legacy.sendMessageStream(legacyMessageParams),
  },
  {
    name: 'A2A.resubscribeTask',
    wireMethod: 'tasks/resubscribe',
    event: legacyEvent,
    invoke: () => legacy.resubscribeTask({ id: 'task-1' }),
  },
  {
    name: 'A2AV1.sendMessageStream',
    wireMethod: 'SendStreamingMessage',
    event: v1Event,
    invoke: () => v1.sendMessageStream(SendMessageRequest.fromJSON(v1MessageParams)),
  },
  {
    name: 'A2AV1.resubscribeTask',
    wireMethod: 'SubscribeToTask',
    event: v1Event,
    invoke: () => v1.resubscribeTask(SubscribeToTaskRequest.fromJSON({ id: 'task-1' })),
  },
];

function sseBlock(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ jsonrpc: '2.0', id: 'request-1', ...payload })}\n\n`;
}

function controlledSseResponse(
  frames: string[],
  options: { close?: boolean; onCancel?: (reason?: unknown) => void | Promise<void> } = {},
) {
  const encoder = new TextEncoder();
  const cancel = vi.fn((reason?: unknown) => options.onCancel?.(reason));
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(frame));
        }
        if (options.close) {
          controller.close();
        }
      },
      cancel,
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );

  return { response, cancel };
}

function mockFetch(response: Response) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function expectSingleStreamRequest(fetchMock: ReturnType<typeof mockFetch>, wireMethod: string) {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const request = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { method?: string };
  expect(request.method).toBe(wireMethod);
  expect(request.method).not.toBe('tasks/cancel');
  expect(request.method).not.toBe('CancelTask');
}

async function collect(stream: AsyncGenerator<unknown, void, undefined>): Promise<unknown[]> {
  const events: unknown[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected stream consumption to reject');
}

function expectParseError(error: unknown) {
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain('Failed to parse A2A stream event');
}

function expectRpcError(error: unknown) {
  expect(error).toBeInstanceOf(MastraClientError);
  expect(error).toMatchObject({
    name: 'MastraClientError',
    message: `A2A stream error - ${JSON.stringify(rpcError)}`,
    body: rpcError,
  });
}

async function withoutUnhandledRejection(run: () => Promise<void>) {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    await run();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.removeListener('unhandledRejection', unhandled);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(streamMethods)('$name response-body cleanup', ({ wireMethod, event, invoke }) => {
  it('cancels the source and releases the body lock when the consumer breaks', async () => {
    const { response, cancel } = controlledSseResponse([sseBlock({ result: event })]);
    const fetchMock = mockFetch(response);

    let eventCount = 0;
    for await (const _event of invoke()) {
      eventCount++;
      break;
    }

    expect(eventCount).toBe(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
    expectSingleStreamRequest(fetchMock, wireMethod);
  });

  it('cancels the source and preserves the error after malformed JSON', async () => {
    const { response, cancel } = controlledSseResponse(['data: {broken}\n\n']);
    const fetchMock = mockFetch(response);

    const error = await captureRejection(collect(invoke()));

    expectParseError(error);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
    expectSingleStreamRequest(fetchMock, wireMethod);
  });

  it('cancels the source and preserves a JSON-RPC stream error', async () => {
    const { response, cancel } = controlledSseResponse([sseBlock({ error: rpcError })]);
    const fetchMock = mockFetch(response);

    const error = await captureRejection(collect(invoke()));

    expectRpcError(error);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
    expectSingleStreamRequest(fetchMock, wireMethod);
  });

  it('releases the body lock without cancelling an exhausted source', async () => {
    const { response, cancel } = controlledSseResponse([sseBlock({ result: event }), sseBlock({ result: event })], {
      close: true,
    });
    const fetchMock = mockFetch(response);

    expect(await collect(invoke())).toHaveLength(2);
    expect(cancel).not.toHaveBeenCalled();
    expect(response.body?.locked).toBe(false);
    expectSingleStreamRequest(fetchMock, wireMethod);
  });

  it('does not surface a rejected source cancellation after a consumer break', async () => {
    const { response, cancel } = controlledSseResponse([sseBlock({ result: event })], {
      onCancel: () => Promise.reject(new Error('transport cancellation failed')),
    });
    const fetchMock = mockFetch(response);

    await withoutUnhandledRejection(async () => {
      let eventCount = 0;
      for await (const _event of invoke()) {
        eventCount++;
        break;
      }
      expect(eventCount).toBe(1);
    });

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
    expectSingleStreamRequest(fetchMock, wireMethod);
  });

  it('does not replace a parse error when source cancellation rejects', async () => {
    const { response, cancel } = controlledSseResponse(['data: {broken}\n\n'], {
      onCancel: () => Promise.reject(new Error('transport cancellation failed')),
    });
    const fetchMock = mockFetch(response);

    await withoutUnhandledRejection(async () => {
      expectParseError(await captureRejection(collect(invoke())));
    });

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
    expectSingleStreamRequest(fetchMock, wireMethod);
  });

  it('does not replace a JSON-RPC error when source cancellation rejects', async () => {
    const { response, cancel } = controlledSseResponse([sseBlock({ error: rpcError })], {
      onCancel: () => Promise.reject(new Error('transport cancellation failed')),
    });
    const fetchMock = mockFetch(response);

    await withoutUnhandledRejection(async () => {
      expectRpcError(await captureRejection(collect(invoke())));
    });

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
    expectSingleStreamRequest(fetchMock, wireMethod);
  });

  it('settles a consumer break without awaiting source cancellation', async () => {
    let finishCancellation!: () => void;
    const pendingCancellation = new Promise<void>(resolve => {
      finishCancellation = resolve;
    });
    const { response, cancel } = controlledSseResponse([sseBlock({ result: event })], {
      onCancel: () => pendingCancellation,
    });
    const fetchMock = mockFetch(response);

    try {
      let eventCount = 0;
      for await (const _event of invoke()) {
        eventCount++;
        break;
      }

      expect(eventCount).toBe(1);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(response.body?.locked).toBe(false);
      expectSingleStreamRequest(fetchMock, wireMethod);
    } finally {
      finishCancellation();
    }
    await pendingCancellation;
  });
});
