// @vitest-environment jsdom
import type { QueueAgentMessageParams } from '@mastra/client-js';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';

const encoder = new TextEncoder();
const sse = (chunk: unknown) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`);

const renderChat = () =>
  renderHookWithProviders(() =>
    useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId: 'thread-1', enableThreadSignals: true }),
  );

const userMessages = (messages: MastraDBMessage[]) => messages.filter(message => message.role === 'user');

describe('useChat queueMessage', () => {
  it('shows a queued message at once under its key, and drops it when the server cancels it', async () => {
    let subscription: ReadableStreamDefaultController<Uint8Array> | undefined;
    const queueAnswered = Promise.withResolvers<void>();
    const queued: QueueAgentMessageParams[] = [];
    server.use(
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/threads/subscribe`, () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            subscription = controller;
          },
        });
        return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
      }),
      http.post<never, QueueAgentMessageParams>(
        `${TEST_BASE_URL}/api/agents/agent-1/queue-message`,
        async ({ request }) => {
          queued.push(await request.json());
          await queueAnswered.promise;
          return HttpResponse.json({ accepted: true, signal: { id: 'signal-2' } });
        },
      ),
    );
    const { result } = renderChat();
    await waitFor(() => expect(subscription).toBeDefined());

    let queuing: Promise<unknown> | undefined;
    act(() => {
      queuing = result.current.queueMessage({
        message: 'And after lunch?',
        clientMessageId: 'shown-1',
        attributes: { timeZone: 'Asia/Tokyo' },
      });
    });

    expect(userMessages(result.current.messages)).toMatchObject([
      { content: { metadata: { status: 'pending', clientMessageId: 'shown-1' } } },
    ]);
    await waitFor(() => expect(queued).toHaveLength(1));
    expect(queued[0]).toMatchObject({
      message: {
        contents: 'And after lunch?',
        attributes: { timeZone: 'Asia/Tokyo' },
        metadata: { clientMessageId: 'shown-1' },
      },
      resourceId: 'resource-1',
      threadId: 'thread-1',
    });

    act(() => {
      subscription!.enqueue(
        sse({
          type: 'data-user-message-pending',
          runId: 'run-1',
          data: {
            id: 'signal-2',
            type: 'user',
            contents: 'And after lunch?',
            metadata: { status: 'queued', clientMessageId: 'shown-1' },
          },
        }),
      );
    });
    await waitFor(() => expect(userMessages(result.current.messages)[0]?.id).toBe('signal-2'));
    expect(userMessages(result.current.messages)).toHaveLength(1);
    await act(async () => {
      queueAnswered.resolve();
      await queuing;
    });

    act(() => {
      subscription!.enqueue(sse({ type: 'data-user-message-cancelled', runId: 'run-1', data: { id: 'signal-2' } }));
    });
    await waitFor(() => expect(userMessages(result.current.messages)).toHaveLength(0));
  });

  it('drops a queued message the server refuses', async () => {
    server.use(
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/threads/subscribe`, () => {
        const body = new ReadableStream<Uint8Array>();
        return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
      }),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/queue-message`, () =>
        HttpResponse.json({ error: 'Thread is busy' }, { status: 409 }),
      ),
    );
    const { result } = renderChat();

    await act(async () => {
      await expect(result.current.queueMessage({ message: 'And after lunch?' })).rejects.toThrow();
    });

    expect(userMessages(result.current.messages)).toHaveLength(0);
  });
});
