// @vitest-environment jsdom
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '../../test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../test/render';
import { useChat } from '../hooks';

const SUBSCRIBE_URL = `${TEST_BASE_URL}/api/agents/agent-1/threads/subscribe`;
const SEND_MESSAGE_URL = `${TEST_BASE_URL}/api/agents/agent-1/send-message`;

// The server can't be reached to send a message: the phone is offline.
const givenSendingFails = () => server.use(http.post(SEND_MESSAGE_URL, () => HttpResponse.error()));

type ThreadStream = {
  request: Record<string, unknown>;
  emit: (chunk: unknown) => Promise<void>;
  heartbeat: () => Promise<void>;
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
      const write = async (text: string) => {
        await act(async () => {
          controller.enqueue(new TextEncoder().encode(text));
        });
      };
      streams.push({
        request: body,
        emit: chunk => write(`data: ${JSON.stringify(chunk)}\n\n`),
        // What the server writes after 25 seconds without a chunk.
        heartbeat: () => write(': heartbeat\n\n'),
        drop: async error => {
          await act(async () => drop(error));
        },
      });
      return new HttpResponse(stream, { headers: { 'content-type': 'text/event-stream' } });
    }),
  );
  let refused = 0;
  return {
    streams,
    refuse: (count: number) => {
      refusals += count;
      refused += count;
    },
    // How many refused requests came in.
    refusedYet: () => refused - refusals,
  };
}

const chunk = (type: string, payload: object, runId = 'run-1') => ({ type, runId, from: 'AGENT', payload });

// A message the server stored, as thread history carries it.
const stored = (id: string, role: 'user' | 'assistant', text: string) => ({
  id,
  role,
  createdAt: new Date('2026-11-29T10:00:00Z'),
  threadId: 'thread-1',
  resourceId: 'resource-1',
  content: { format: 2, parts: [{ type: 'text', text }] },
});
const history = (activeRunId: string | null) =>
  chunk('thread-history', { messages: [], hasMore: false, activeRunId }, '');

// What the server stored of a reply that failed: what it wrote, then why it failed as an error part, under the run.
const storedFailure = (id: string, text: string, error: { name: string; message: string }, runId = 'run-1') => ({
  ...stored(id, 'assistant', text),
  content: {
    format: 2,
    parts: [
      { type: 'text', text },
      { type: 'error', error },
    ],
    metadata: { runId },
  },
});

// Why a run failed, as the server sends and saves it.
const overloaded = { name: 'AI_APICallError', message: 'The model is overloaded', statusCode: 529 };

// Why each run failed, as the messages useChat builds from error chunks say it: what a chat that draws only text shows.
const failureNotices = (messages: MastraDBMessage[]) =>
  messages
    .filter(message => message.content.metadata?.status === 'error')
    .map(message => ({
      runId: message.content.metadata?.runId,
      text: message.content.parts.map(part => (part.type === 'text' ? part.text : '')).join(''),
    }));

// The conversation's order, each failure notice as 'failure'.
const order = (messages: MastraDBMessage[]) =>
  messages.map(message => (message.content.metadata?.status === 'error' ? 'failure' : message.id));

// What the chat showed as running, from each render on.
function renderChat(options: Pick<Parameters<typeof useChat>[0], 'withInitialHistory'> = {}) {
  const running: boolean[] = [];
  const rendered = renderHookWithProviders(() => {
    const chat = useChat({
      agentId: 'agent-1',
      resourceId: 'resource-1',
      threadId: 'thread-1',
      enableThreadSignals: true,
      ...options,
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

  // A follow-up sent while the phone is offline fails. useChat marked the chat idle, so apps showed the reply the server
  // was still writing as stopped, and offered to retry it.
  it('keeps showing the reply as running when a follow-up fails to send while it streams', async () => {
    const { streams } = givenThreadStreams();
    givenSendingFails();
    const { result, unmount, sinceItRan } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await waitFor(() => expect(result.current.isRunning).toBe(true));

      let sendError: unknown;
      await act(async () => {
        await result.current
          .sendMessage({ mode: 'stream', message: 'And then?', threadId: 'thread-1' })
          .catch(error => (sendError = error));
      });

      expect(sendError).toBeInstanceOf(Error);
      expect(sinceItRan()).not.toContain(false);
      expect(result.current.messages.filter(message => message.role === 'user')).toEqual([]);
      await streams[0]!.emit(chunk('thread-run-status', { status: 'success' }));
      await waitFor(() => expect(result.current.isRunning).toBe(false));
    } finally {
      unmount();
    }
  });

  it('keeps a reply waiting on an approval paused when a follow-up fails to send', async () => {
    const { streams } = givenThreadStreams();
    givenSendingFails();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.emit(chunk('tool-call-approval', { toolCallId: 'approval-1', toolName: 'refund', args: {} }));
      await streams[0]!.emit(chunk('thread-run-status', { status: 'suspended' }));
      await waitFor(() => expect(result.current.isAwaitingToolApproval).toBe(true));
      await waitFor(() => expect(result.current.isRunning).toBe(false));

      await act(async () => {
        await result.current
          .sendMessage({ mode: 'stream', message: 'And then?', threadId: 'thread-1' })
          .catch(() => {});
      });

      expect(result.current.isRunning).toBe(false);
      expect(result.current.isAwaitingToolApproval).toBe(true);
    } finally {
      unmount();
    }
  });

  it('stops showing the chat as running when a follow-up fails to send after the reply ended', async () => {
    const { streams } = givenThreadStreams();
    givenSendingFails();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.emit(chunk('thread-run-status', { status: 'success' }));
      await waitFor(() => expect(result.current.isRunning).toBe(false));

      await act(async () => {
        await result.current
          .sendMessage({ mode: 'stream', message: 'And then?', threadId: 'thread-1' })
          .catch(() => {});
      });

      expect(result.current.isRunning).toBe(false);
    } finally {
      unmount();
    }
  });

  // A server without thread signals streams the reply over the send's own request: once that drops, nothing says the
  // reply ended.
  it('stops showing the chat as running when the reply streamed over the send drops, on a server without thread signals', async () => {
    const { streams } = givenThreadStreams();
    server.use(
      http.post(SEND_MESSAGE_URL, () => HttpResponse.json({ error: 'Not found' }, { status: 404 })),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/signals`, () =>
        HttpResponse.json({ error: 'Not found' }, { status: 404 }),
      ),
      http.post(`${TEST_BASE_URL}/api/agents/agent-1/stream`, async ({ request }) => {
        const { runId } = (await request.json()) as { runId: string };
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk('start', {}, runId))}\n\n`));
            setTimeout(() => controller.error(new TypeError('network error')), 20);
          },
        });
        return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
      }),
    );
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));

      let sendError: unknown;
      await act(async () => {
        await result.current
          .sendMessage({ mode: 'stream', message: 'Hello?', threadId: 'thread-1' })
          .catch(error => (sendError = error));
      });

      expect(sendError).toBeInstanceOf(Error);
      await waitFor(() => expect(result.current.isRunning).toBe(false));
    } finally {
      unmount();
    }
  });

  it('keeps showing the reply as running through the reconnect when a follow-up failed to send while the stream was down', async () => {
    const { streams, refuse, refusedYet } = givenThreadStreams();
    givenSendingFails();
    const { result, unmount, sinceItRan } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await waitFor(() => expect(result.current.isRunning).toBe(true));
      refuse(2);
      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(refusedYet()).toBe(1), { timeout: 3000 });

      await act(async () => {
        await result.current
          .sendMessage({ mode: 'stream', message: 'And then?', threadId: 'thread-1' })
          .catch(() => {});
      });
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 5000 });
      await streams[1]!.emit(history('run-1'));

      expect(result.current.isRunning).toBe(true);
      expect(sinceItRan()).not.toContain(false);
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

  // The server tells why the reply failed with its outcome when the stream reopens: the app shows it as it would have
  // live, instead of a reply that just stopped.
  it('shows why the reply failed while the network was down', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.emit(chunk('text-delta', { id: 'text-1', text: 'Here is the first half' }));
      await waitFor(() => expect(result.current.isRunning).toBe(true));

      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      await streams[1]!.emit(history(null));
      await streams[1]!.emit(chunk('error', { error: { name: 'Error', message: 'The model is overloaded' } }));
      await streams[1]!.emit(chunk('thread-run-status', { status: 'failed' }));

      await waitFor(() => expect(result.current.isRunning).toBe(false));
      const failures = result.current.messages.filter(message => message.content.metadata?.status === 'error');
      expect(failures).toHaveLength(1);
      expect(JSON.stringify(failures[0]!.content.parts)).toContain('The model is overloaded');
    } finally {
      unmount();
    }
  });

  // Core replays why a run failed to every subscription that reopens after it: a second drop must not show it twice.
  it('shows why the reply failed once, however many times the stream reopens', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    const failures = () => result.current.messages.filter(message => message.content.metadata?.status === 'error');
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      for (const stream of [1, 2]) {
        await streams[stream]!.emit(history(null));
        await streams[stream]!.emit(chunk('error', { error: { name: 'Error', message: 'The model is overloaded' } }));
        await streams[stream]!.emit(chunk('thread-run-status', { status: 'failed' }));
        await waitFor(() => expect(failures()).toHaveLength(1));
        if (stream === 1) {
          await streams[1]!.drop(new TypeError('network error'));
          await waitFor(() => expect(streams).toHaveLength(3), { timeout: 3000 });
        }
      }

      expect(failures()).toHaveLength(1);
    } finally {
      unmount();
    }
  });

  // The failure arrives live, then core replays it to the reopened stream, whose history holds it as saved.
  it('shows the saved reply and says why it failed once, when the stream reopens after it failed live', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.emit(chunk('text-delta', { id: 'text-1', text: 'Here is the first half' }));
      await streams[0]!.emit(chunk('error', { error: overloaded }));
      await streams[0]!.emit(chunk('thread-run-status', { status: 'failed' }));
      await waitFor(() => expect(result.current.isRunning).toBe(false));

      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      await streams[1]!.emit(
        chunk(
          'thread-history',
          {
            messages: [storedFailure('msg-1', 'Here is the first half', overloaded)],
            hasMore: false,
            activeRunId: null,
          },
          '',
        ),
      );
      await streams[1]!.emit(chunk('error', { error: overloaded }));
      await streams[1]!.emit(chunk('thread-run-status', { status: 'failed' }));

      expect(order(result.current.messages)).toEqual(['msg-1', 'failure']);
      expect(result.current.messages[0]!.content.parts).toEqual([
        { type: 'text', text: 'Here is the first half' },
        { type: 'error', error: overloaded },
      ]);
      expect(failureNotices(result.current.messages)).toEqual([{ runId: 'run-1', text: 'The model is overloaded' }]);
    } finally {
      unmount();
    }
  });

  // The stream reopened before the server saved the failed reply: its history didn't hold the failure yet, so the app
  // showed the replayed one. The next reopen's history holds it as saved, and core replays it again.
  it('shows the saved reply and says why it failed once, when a later history brings the saved failure', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.emit(chunk('text-delta', { id: 'text-1', text: 'Here is the first half' }));
      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      await streams[1]!.emit(history(null));
      await streams[1]!.emit(chunk('error', { error: overloaded }));
      await streams[1]!.emit(chunk('thread-run-status', { status: 'failed' }));
      await waitFor(() => expect(failureNotices(result.current.messages)).toHaveLength(1));

      await streams[1]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(3), { timeout: 3000 });
      await streams[2]!.emit(
        chunk(
          'thread-history',
          {
            messages: [storedFailure('msg-1', 'Here is the first half', overloaded)],
            hasMore: false,
            activeRunId: null,
          },
          '',
        ),
      );
      await streams[2]!.emit(chunk('error', { error: overloaded }));
      await streams[2]!.emit(chunk('thread-run-status', { status: 'failed' }));

      expect(order(result.current.messages)).toEqual(['msg-1', 'failure']);
      expect(failureNotices(result.current.messages)).toEqual([{ runId: 'run-1', text: 'The model is overloaded' }]);
    } finally {
      unmount();
    }
  });

  // Two replies in a row fail the same way, say an overloaded model: each failed, and each shows why.
  it('shows why each of two replies that failed the same way failed when the stream reopens', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      for (const run of ['run-1', 'run-2']) {
        const messageId = run === 'run-1' ? 'msg-1' : 'msg-2';
        await streams[0]!.emit(chunk('start', { messageId }, run));
        await streams[0]!.emit(chunk('text-delta', { id: `text-${run}`, text: 'Let me check' }, run));
        await streams[0]!.emit(chunk('error', { error: overloaded }, run));
        await streams[0]!.emit(chunk('thread-run-status', { status: 'failed' }, run));
      }
      await waitFor(() => expect(failureNotices(result.current.messages)).toHaveLength(2));

      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      await streams[1]!.emit(
        chunk(
          'thread-history',
          {
            messages: [
              storedFailure('msg-1', 'Let me check', overloaded, 'run-1'),
              storedFailure('msg-2', 'Let me check', overloaded, 'run-2'),
            ],
            hasMore: false,
            activeRunId: null,
          },
          '',
        ),
      );
      for (const run of ['run-1', 'run-2']) {
        await streams[1]!.emit(chunk('error', { error: overloaded }, run));
        await streams[1]!.emit(chunk('thread-run-status', { status: 'failed' }, run));
      }

      expect(order(result.current.messages)).toEqual(['msg-1', 'failure', 'msg-2', 'failure']);
      expect(failureNotices(result.current.messages).map(notice => notice.runId)).toEqual(['run-1', 'run-2']);
    } finally {
      unmount();
    }
  });

  it('shows why the interrupted reply failed while a newer reply that started meanwhile runs', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      await streams[1]!.emit(history('run-2'));
      await streams[1]!.emit(chunk('error', { error: { name: 'Error', message: 'The model is overloaded' } }));
      await streams[1]!.emit(chunk('thread-run-status', { status: 'failed' }));

      const failures = result.current.messages.filter(message => message.content.metadata?.status === 'error');
      expect(failures).toHaveLength(1);
      expect(JSON.stringify(failures[0]!.content.parts)).toContain('The model is overloaded');
      expect(result.current.isRunning).toBe(true);
    } finally {
      unmount();
    }
  });

  // The older reply's failure arrives before the newer reply streams on: placed last, it took the newer reply's text.
  it('shows why the interrupted reply failed under it, and the newer reply streams on into its own message', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.emit(chunk('text-delta', { id: 'text-1', text: 'Here is the first half' }));
      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      await streams[1]!.emit(
        chunk(
          'thread-history',
          {
            messages: [stored('question-2', 'user', 'And the second?'), stored('msg-2', 'assistant', 'The second')],
            hasMore: false,
            activeRunId: 'run-2',
          },
          '',
        ),
      );
      await streams[1]!.emit(chunk('error', { error: { name: 'Error', message: 'The model is overloaded' } }));
      await streams[1]!.emit(chunk('thread-run-status', { status: 'failed' }));

      await streams[1]!.emit(chunk('start', { messageId: 'msg-2' }, 'run-2'));
      await streams[1]!.emit(chunk('text-delta', { id: 'text-2', text: ' answer goes on.' }, 'run-2'));

      const texts = result.current.messages.map(message => ({
        id: message.id,
        status: message.content.metadata?.status,
        text: message.content.parts
          .map(part => (part.type === 'text' ? part.text : part.type === 'error' ? part.error.message : ''))
          .join(''),
      }));
      const failure = texts.findIndex(message => message.status === 'error');
      expect(texts.find(message => message.id === 'msg-2')?.text).toBe('The second answer goes on.');
      expect(texts[failure]!.text).toContain('The model is overloaded');
      expect(texts[failure]!.text).not.toContain('answer goes on');
      expect(texts.map(message => message.id)).toEqual(['msg-1', texts[failure]!.id, 'question-2', 'msg-2']);
    } finally {
      unmount();
    }
  });

  it('keeps what the interrupted reply wrote and why it failed above the newer reply, which streams on into its own message, when the chat opens on history', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat({ withInitialHistory: true });
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(
        chunk('thread-history', { messages: [stored('question-1', 'user', 'The first?')], hasMore: false }, ''),
      );
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.emit(chunk('text-delta', { id: 'text-1', text: 'Here is the first half' }));
      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });
      await streams[1]!.emit(
        chunk(
          'thread-history',
          {
            messages: [
              stored('question-1', 'user', 'The first?'),
              stored('question-2', 'user', 'And the second?'),
              stored('msg-2', 'assistant', 'The second'),
            ],
            hasMore: false,
            activeRunId: 'run-2',
          },
          '',
        ),
      );
      await streams[1]!.emit(chunk('error', { error: { name: 'Error', message: 'The model is overloaded' } }));
      await streams[1]!.emit(chunk('thread-run-status', { status: 'failed' }));

      await streams[1]!.emit(chunk('start', { messageId: 'msg-2' }, 'run-2'));
      await streams[1]!.emit(chunk('text-delta', { id: 'text-2', text: ' answer goes on.' }, 'run-2'));

      const texts = result.current.messages.map(message => ({
        id: message.id,
        status: message.content.metadata?.status,
        text: message.content.parts
          .map(part => (part.type === 'text' ? part.text : part.type === 'error' ? part.error.message : ''))
          .join(''),
      }));
      const failure = texts.find(message => message.status === 'error');
      expect(texts.find(message => message.id === 'msg-2')?.text).toBe('The second answer goes on.');
      expect(texts.find(message => message.id === 'msg-1')?.text).toBe('Here is the first half');
      expect(failure?.text).toContain('The model is overloaded');
      expect(texts.map(message => message.id)).toEqual(['question-1', 'msg-1', failure?.id, 'question-2', 'msg-2']);
    } finally {
      unmount();
    }
  });

  it('streams the newer reply on into its own message when it opens on why an older reply it never showed failed', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(
        chunk(
          'thread-history',
          {
            messages: [
              stored('question-1', 'user', 'The first?'),
              stored('question-2', 'user', 'And the second?'),
              stored('msg-2', 'assistant', 'The second'),
            ],
            hasMore: false,
            activeRunId: 'run-2',
          },
          '',
        ),
      );
      await streams[0]!.emit(chunk('error', { error: { name: 'Error', message: 'The model is overloaded' } }));
      await streams[0]!.emit(chunk('thread-run-status', { status: 'failed' }));

      await streams[0]!.emit(chunk('start', { messageId: 'msg-2' }, 'run-2'));
      await streams[0]!.emit(chunk('text-delta', { id: 'text-2', text: ' answer goes on.' }, 'run-2'));

      const texts = result.current.messages.map(message =>
        message.content.parts.map(part => (part.type === 'text' ? part.text : '')).join(''),
      );
      // The page can't tell which of its messages the older reply wrote: it shows nothing it can't place.
      expect(result.current.messages.map(message => message.id)).toEqual(['question-1', 'question-2', 'msg-2']);
      expect(texts.at(-1)).toBe('The second answer goes on.');
    } finally {
      unmount();
    }
  });

  it('drops the approval the interrupted reply waited on once a newer reply took over', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.emit(chunk('tool-call-approval', { toolCallId: 'approval-1', toolName: 'refund', args: {} }));
      await waitFor(() => expect(result.current.isAwaitingToolApproval).toBe(true));
      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });

      await streams[1]!.emit(history('run-2'));

      await waitFor(() => expect(result.current.isAwaitingToolApproval).toBe(false));
      expect(result.current.isRunning).toBe(true);
    } finally {
      unmount();
    }
  });

  it.each([
    ['names no run', null],
    ['names the same run', 'run-1'],
  ])('keeps the approval the reply waits on when the reopened history %s', async (_case, activeRunId) => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await streams[0]!.emit(chunk('tool-call-approval', { toolCallId: 'approval-1', toolName: 'refund', args: {} }));
      await waitFor(() => expect(result.current.isAwaitingToolApproval).toBe(true));
      await streams[0]!.drop(new TypeError('network error'));
      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 3000 });

      await streams[1]!.emit(history(activeRunId));

      expect(result.current.isAwaitingToolApproval).toBe(true);
      expect(result.current.isRunning).toBe(false);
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

// Core replays why the thread's last reply failed to every stream that opens after it, right behind the history that
// already holds that failure as saved.
describe('useChat when it opens on a thread whose last reply failed', () => {
  const openedOn = (messages: unknown[]) =>
    chunk('thread-history', { messages, hasMore: false, activeRunId: null }, '');
  const failedThread = [
    stored('question-1', 'user', 'The first?'),
    storedFailure('msg-1', 'Here is the first half', overloaded),
  ];

  // A chat that draws only text reads why from the notice; one that draws error parts matches the two by run id.
  it('keeps the saved failure and says why the reply failed once, as text', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat({ withInitialHistory: true });
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(openedOn(failedThread));
      await streams[0]!.emit(chunk('error', { error: overloaded }));
      await streams[0]!.emit(chunk('thread-run-status', { status: 'failed' }));

      await waitFor(() => expect(order(result.current.messages)).toEqual(['question-1', 'msg-1', 'failure']));
      expect(failureNotices(result.current.messages)).toEqual([{ runId: 'run-1', text: 'The model is overloaded' }]);
      expect(result.current.messages[1]!.content.metadata?.runId).toBe('run-1');
    } finally {
      unmount();
    }
  });

  it('shows why the reply failed as an error part under what it wrote, when nothing replays it', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount } = renderChat({ withInitialHistory: true });
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(openedOn(failedThread));

      await waitFor(() => expect(result.current.messages.map(message => message.id)).toEqual(['question-1', 'msg-1']));
      expect(result.current.messages[1]!.content.parts).toEqual([
        { type: 'text', text: 'Here is the first half' },
        { type: 'error', error: overloaded },
      ]);
    } finally {
      unmount();
    }
  });
});

// A connection a phone leaves on a dead network can stay open without failing, and nothing more arrives on it: the
// server writes at least a heartbeat every 25 seconds, so a stream silent for a minute is dead.
describe('useChat when the thread stream goes silent', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reopens a thread stream that sent nothing for a minute, and keeps the reply running', async () => {
    const { streams } = givenThreadStreams();
    const { result, unmount, sinceItRan } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      await streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
      await waitFor(() => expect(result.current.isRunning).toBe(true));

      await act(() => vi.advanceTimersByTimeAsync(59_000));
      expect(streams).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(2_000));

      await waitFor(() => expect(streams).toHaveLength(2));
      expect(streams[1]!.request).toMatchObject({ withInitialHistory: true });
      await streams[1]!.emit(history('run-1'));
      expect(sinceItRan()).not.toContain(false);
    } finally {
      unmount();
    }
  });

  it('keeps a thread stream open while the server writes heartbeats', async () => {
    const { streams } = givenThreadStreams();
    const { unmount } = renderChat();
    try {
      await waitFor(() => expect(streams).toHaveLength(1));
      for (let beat = 0; beat < 6; beat++) {
        await act(() => vi.advanceTimersByTimeAsync(25_000));
        await streams[0]!.heartbeat();
      }

      expect(streams).toHaveLength(1);
    } finally {
      unmount();
    }
  });
});

// Reopening backs off up to 10 seconds while the network is down. When the browser says it is back, or the page comes
// back to the foreground (a phone pauses pages in the background), waiting out the rest only delays the reply.
describe('useChat when the network comes back', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function droppedWhileOffline() {
    const threadStreams = givenThreadStreams();
    const chat = renderChat();
    await waitFor(() => expect(threadStreams.streams).toHaveLength(1));
    await threadStreams.streams[0]!.emit(chunk('start', { messageId: 'msg-1' }));
    // Offline: the first reopens fail, until the next one waits 2 seconds.
    threadStreams.refuse(2);
    await threadStreams.streams[0]!.drop(new TypeError('network error'));
    await waitFor(() => expect(threadStreams.refusedYet()).toBe(2), { timeout: 3000 });
    return { ...threadStreams, ...chat };
  }

  it('reopens the thread stream at once when the browser is back online', async () => {
    const { streams, unmount } = await droppedWhileOffline();
    try {
      await act(async () => {
        window.dispatchEvent(new Event('online'));
      });

      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 300 });
    } finally {
      unmount();
    }
  });

  it('reopens the thread stream at once when the page comes back to the foreground, not when it leaves it', async () => {
    const { streams, unmount } = await droppedWhileOffline();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      visibility.mockReturnValue('hidden');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(streams).toHaveLength(1);

      visibility.mockReturnValue('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });

      await waitFor(() => expect(streams).toHaveLength(2), { timeout: 300 });
    } finally {
      unmount();
    }
  });
});
