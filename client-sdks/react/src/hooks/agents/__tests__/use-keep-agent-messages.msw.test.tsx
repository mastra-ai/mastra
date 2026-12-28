// @vitest-environment jsdom
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { DefaultOptions } from '@tanstack/react-query';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { TEST_BASE_URL } from '../../../test/render';
import { useDeleteThread } from '../../memory/use-memory';
import { useAgentMessages, useKeepAgentMessages } from '../use-agent-messages';

const THREAD_URL = `${TEST_BASE_URL}/api/memory/threads/:threadId`;

const message = (id: string): MastraDBMessage => ({
  id,
  role: 'user',
  createdAt: new Date(1700000000000),
  content: { format: 2, parts: [{ type: 'text', text: id }] },
});

interface ThreadProps {
  threadId?: string;
  agentId?: string;
  requestContext?: Record<string, unknown>;
  isRunning?: boolean;
  onDeleted?: () => void;
}

/** A thread as an app shows it. */
function Thread({ threadId = 'a', agentId = 'agent-1', requestContext, isRunning = false, onDeleted }: ThreadProps) {
  const thread = { threadId, agentId, requestContext };
  const { data, isPlaceholderData, error, isFetching, refetch } = useAgentMessages({ ...thread, memory: true });
  const { mutate: deleteThread } = useDeleteThread(onDeleted && { queryOptions: { onSuccess: onDeleted } });
  useKeepAgentMessages({ ...thread, isRunning });
  shown = { isKept: isPlaceholderData, ids: data?.messages.map(({ id }) => id) };
  return (
    <>
      <p>{isFetching ? 'Loading' : error ? 'Failed' : 'Loaded'}</p>
      <button onClick={() => deleteThread({ threadId, agentId })}>Delete</button>
      <button onClick={() => void refetch()}>Refetch</button>
    </>
  );
}

let shown: { isKept: boolean; ids: string[] | undefined } | undefined;
const NOTHING = { isKept: false, ids: undefined };

let historyRequests = 0;

/** Answers the thread's history once `gate` settles, or right away without one. */
const serveHistory = (ids: string[], gate?: Promise<unknown>) =>
  server.use(
    http.get(`${THREAD_URL}/messages`, async () => {
      historyRequests++;
      await gate;
      return HttpResponse.json({ messages: ids.map(message), hasMore: false });
    }),
  );
const holdHistory = () => server.use(http.get(`${THREAD_URL}/messages`, () => delay('infinite')));
const refuseHistory = (status: number) =>
  server.use(http.get(`${THREAD_URL}/messages`, () => HttpResponse.json({ error: 'no' }, { status })));

function renderApp(defaultOptions?: DefaultOptions) {
  const queryClient = new QueryClient({ defaultOptions });
  const app = (page: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <MastraReactProvider baseUrl={TEST_BASE_URL}>{page}</MastraReactProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(app(null));
  const show = async (thread: ThreadProps, status: string) => {
    rerender(app(<Thread {...thread} />));
    await screen.findByText(status);
  };
  const leave = async () => {
    rerender(app(<p>Elsewhere</p>));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  };
  return {
    queryClient,
    show,
    leave,
    /** Opens a thread, waits for its history and leaves it. */
    visit: async (thread: ThreadProps = {}) => {
      await show(thread, 'Loaded');
      await leave();
    },
    /** Opens a thread whose history doesn't come, which leaves what was kept of it. */
    reopen: async (thread: ThreadProps = {}) => {
      holdHistory();
      await show(thread, 'Loading');
    },
  };
}

describe('useKeepAgentMessages', () => {
  beforeEach(() => {
    server.resetHandlers();
    historyRequests = 0;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  describe('when a thread is opened again', () => {
    it('opens on what the server sent last time, then on what it sends now', async () => {
      const { show, visit } = renderApp();
      serveHistory(['m1', 'm2']);
      await visit();
      expect(historyRequests).toBe(1);

      const history = Promise.withResolvers<void>();
      serveHistory(['m1', 'm2', 'm3'], history.promise);
      await show({}, 'Loading');
      expect(shown).toEqual({ isKept: true, ids: ['m1', 'm2'] });

      history.resolve();
      await show({}, 'Loaded');
      expect(shown).toEqual({ isKept: false, ids: ['m1', 'm2', 'm3'] });
      expect(historyRequests).toBe(2);
    });

    it('still opens on it as kept after a visit too short for its history to load', async () => {
      const { show, visit, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();

      const history = Promise.withResolvers<void>();
      serveHistory(['late'], history.promise);
      await show({}, 'Loading');
      history.resolve();
      await leave();
      await reopen();
      expect(shown).toEqual({ isKept: true, ids: ['m1'] });
    });

    it('loads as usual when the thread was empty', async () => {
      const { visit, reopen } = renderApp();
      serveHistory([]);
      await visit();
      await reopen();
      expect(shown).toEqual(NOTHING);
    });
  });

  describe('when the thread was last visited a while ago', () => {
    it.each([undefined, 0, Infinity])('keeps it for five minutes, with a default gcTime of %s', async gcTime => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { visit, reopen } = renderApp({ queries: { gcTime } });
      serveHistory(['m1']);
      await visit();
      vi.advanceTimersByTime(4 * 60_000);
      await visit();
      vi.advanceTimersByTime(4 * 60_000);
      await reopen();
      expect(shown).toEqual({ isKept: true, ids: ['m1'] });
    });

    it('lets go of it after that', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { visit, reopen } = renderApp({ queries: { gcTime: Infinity } });
      serveHistory(['m1']);
      await visit();
      vi.advanceTimersByTime(5 * 60_000);
      await reopen();
      expect(shown).toEqual(NOTHING);
    });
  });

  describe('when a run wrote to the thread', () => {
    it.each([
      ['has ended', [{ isRunning: true }, {}]],
      ['is still going', [{ isRunning: true }]],
    ])('keeps what the server has once it %s', async (_, steps) => {
      const { show, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await show({}, 'Loaded');
      for (const step of steps) await show(step, 'Loaded');
      serveHistory(['m1', 'question', 'reply']);
      await leave();
      await reopen();
      expect(shown).toEqual({ isKept: true, ids: ['m1', 'question', 'reply'] });
    });
  });

  describe('when the server refuses the thread', () => {
    it.each([403, 404])('shows nothing of it after a %i', async status => {
      const { show, visit, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();
      refuseHistory(status);
      await show({}, 'Failed');
      expect(shown).toEqual(NOTHING);
      await leave();
      await reopen();
      expect(shown).toEqual(NOTHING);
    });

    it('keeps nothing when that came after the thread had loaded', async () => {
      const { show, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await show({}, 'Loaded');
      refuseHistory(403);
      screen.getByRole('button', { name: 'Refetch' }).click();
      await screen.findByText('Failed');
      await leave();
      await reopen();
      expect(shown).toEqual(NOTHING);
    });
  });

  describe('when the thread was deleted', () => {
    it('never shows its messages again, whatever the app does on success', async () => {
      server.use(http.delete(THREAD_URL, () => HttpResponse.json({ result: 'ok' })));
      const { show, visit, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();
      const onDeleted = vi.fn();
      await show({ onDeleted }, 'Loaded');
      refuseHistory(404);
      screen.getByRole('button', { name: 'Delete' }).click();
      await waitFor(() => expect(onDeleted).toHaveBeenCalled());
      await leave();
      await reopen();
      expect(shown).toEqual(NOTHING);
    });
  });

  describe('when the cache is cleared with the thread still open, as on sign-out', () => {
    it('keeps nothing as the thread closes', async () => {
      const { show, leave, reopen, queryClient } = renderApp();
      serveHistory(['m1']);
      await show({}, 'Loaded');
      queryClient.clear();
      await leave();
      await reopen();
      expect(shown).toEqual(NOTHING);
    });
  });

  describe('when something else is opened', () => {
    it.each<[string, ThreadProps]>([
      ['another thread', { threadId: 'b' }],
      ['another agent', { agentId: 'agent-2' }],
      ['another request context', { requestContext: { tenant: 'b' } }],
    ])('shows nothing of the thread in %s', async (_, thread) => {
      const { visit, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();
      await reopen(thread);
      expect(shown).toEqual(NOTHING);
    });

    it('keeps each thread apart when the app stays on the same screen', async () => {
      const { show, reopen } = renderApp();
      serveHistory(['of a']);
      await show({}, 'Loaded');
      serveHistory(['of b']);
      await show({ threadId: 'b' }, 'Loaded');
      await reopen();
      expect(shown).toEqual({ isKept: true, ids: ['of a'] });
      await reopen({ threadId: 'b' });
      expect(shown).toEqual({ isKept: true, ids: ['of b'] });
    });
  });
});
