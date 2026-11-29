// @vitest-environment jsdom
import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';

const SUBSCRIBE_URL = `${TEST_BASE_URL}/api/agents/agent-1/threads/subscribe`;

type ThreadStream = {
  request: Record<string, unknown>;
  emit: (chunk: unknown) => Promise<void>;
  drop: (error: Error) => Promise<void>;
};

// The thread streams the server opens, in order. A test writes chunks to each one, or drops it the way a phone
// switching networks drops a connection mid-reply. `refuse` makes the next subscribe request fail at the network.
function givenThreadStreams() {
  const streams: ThreadStream[] = [];
  let refusals = 0;
  server.use(
    http.post(SUBSCRIBE_URL, async ({ request }) => {
      if (refusals > 0) {
        refusals--;
        return HttpResponse.error();
      }
      const body = (await request.json()) as Record<string, unknown>;
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let drop!: (error: Error) => void;
      const dropped = new Promise<never>((_, reject) => (drop = reject));
      const stream = new ReadableStream<Uint8Array>({
        start(value) {
          controller = value;
        },
        async pull(value) {
          await dropped.catch(error => value.error(error));
        },
      });
      streams.push({
        request: body,
        emit: async chunk => {
          await act(async () => {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
          });
        },
        drop: async error => {
          await act(async () => drop(error));
        },
      });
      return new HttpResponse(stream, { headers: { 'content-type': 'text/event-stream' } });
    }),
  );
  return {
    streams,
    refuse: (count: number) => {
      refusals += count;
    },
  };
}

const chunk = (type: string, payload: object, runId = 'run-1') => ({ type, runId, from: 'AGENT', payload });
const history = (activeRunId: string | null) =>
  chunk('thread-history', { messages: [], hasMore: false, activeRunId }, '');

// What the chat showed as running, from each render on.
function renderChat() {
  const running: boolean[] = [];
  const rendered = renderHookWithProviders(() => {
    const chat = useChat({
      agentId: 'agent-1',
      resourceId: 'resource-1',
      threadId: 'thread-1',
      enableThreadSignals: true,
    });
    running.push(chat.isRunning);
    return chat;
  });
  return { ...rendered, running, sinceItRan: () => running.slice(running.indexOf(true)) };
}

describe('useChat when the thread stream drops mid-reply', () => {
  beforeEach(() => {
    // The dropped stream is reported; the chat reconnects on its own.
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A phone switching from 5G to Wi-Fi drops the thread stream while the agent still writes the reply on the server.
  // useChat used to mark the run idle at once, so apps showed the reply as stopped, and offered to retry a turn the
  // server was still answering, until the reopened stream said otherwise.
  it('keeps showing the reply as running while it reconnects, then until the reply ends', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount, sinceItRan } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.emit(chunk('text-delta', { id: 'text-1', text: 'Here is the first half' }));
      await waitFor(() => expect(result.current.isRunning).toBe(true));

      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      await streams[1]!.emit(history('run-1'));
      await streams[1]!.emit(chunk('text-delta', { id: 'text-1', text: ' and here is the rest.' }));

      expect(streams[1]!.request).toMatchObject({ withInitialHistory: true });
      expect(sinceItRan()).not.toContain(false);
      await streams[1]!.emit(chunk('thread-run-status', { status: 'success' }));
      await waitFor(() => expect(result.current.isRunning).toBe(false));
    } finally {
      unmount();
    }
  });

  it('keeps showing the reply as running while reconnecting fails, until a stream opens again', async () => {
    const { streams, refuse } = givenThreadStreams();
    const { result, unmount, sinceItRan } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await waitFor(() => expect(result.current.isRunning).toBe(true));

      refuse(1);
      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 5000 });
      await streams[1]!.emit(history('run-1'));

      expect(sinceItRan()).not.toContain(false);
    } finally {
      unmount();
    }
  });

  it('stops showing the reply as running once the reopened stream shows it ended while the network was down', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await waitFor(() => expect(result.current.isRunning).toBe(true));

      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      await streams[1]!.emit(history(null));

      await waitFor(() => expect(result.current.isRunning).toBe(false));
    } finally {
      unmount();
    }
  });

  it('shows a newer reply that started while the network was down as running', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await waitFor(() => expect(result.current.isRunning).toBe(true));

      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      await streams[1]!.emit(history('run-2'));
      await streams[1]!.emit(chunk('thread-run-status', { status: 'success' }));

      expect(result.current.isRunning).toBe(true);
      await streams[1]!.emit(chunk('thread-run-status', { status: 'success' }, 'run-2'));
      await waitFor(() => expect(result.current.isRunning).toBe(false));
    } finally {
      unmount();
    }
  });
});
