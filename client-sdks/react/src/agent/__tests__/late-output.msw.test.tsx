// @vitest-environment jsdom
import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { expect, it } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';

it('keeps an aborted reply closed when model output for its run arrives late', async () => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  server.use(
    http.post(
      `${TEST_BASE_URL}/api/agents/agent-1/threads/subscribe`,
      () =>
        new HttpResponse(
          new ReadableStream<Uint8Array>({
            start(value) {
              controller = value;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    ),
  );
  const { result, unmount } = renderHookWithProviders(() =>
    useChat({ agentId: 'agent-1', resourceId: 'resource-1', threadId: 'thread-1', enableThreadSignals: true }),
  );
  const emit = async (type: string, payload: Record<string, unknown> = {}) => {
    await act(async () => {
      controller?.enqueue(
        new TextEncoder().encode(`data: ${JSON.stringify({ type, runId: 'run-1', from: 'AGENT', payload })}\n\n`),
      );
    });
  };
  try {
    await waitFor(() => expect(controller).toBeDefined());
    await emit('start', { messageId: 'a1' });
    await emit('step-start', { messageId: 'a1' });
    await emit('text-start', { id: 't1' });
    await emit('text-delta', { id: 't1', text: 'first' });
    await emit('abort');
    await emit('text-delta', { id: 't1', text: 'late' });

    await waitFor(() => {
      const reply = result.current.messages.find(message => message.id === 'a1');
      expect(reply?.content.parts.filter(part => part.type === 'text')).toEqual([
        expect.objectContaining({ text: 'first', state: 'done' }),
      ]);
    });
  } finally {
    unmount();
    controller?.close();
  }
});
