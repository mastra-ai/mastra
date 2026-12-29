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
  memory?: boolean;
  onDeleted?: () => void;
}

/** A thread as an app shows it. */
function Thread({
  threadId = 'a',
  agentId = 'agent-1',
  requestContext,
  isRunning = false,
  memory = true,
  onDeleted,
}: ThreadProps) {
  const thread = { threadId, agentId, requestContext };
  const { data, isPlaceholderData, error, isFetching, refetch, fetchNextPage } = useAgentMessages({
    ...thread,
    memory,
  });
  useKeepAgentMessages({ ...thread, isRunning });
  shown = { isKept: isPlaceholderData, ids: data?.messages.map(({ id }) => id) };
  return (
    <>
      <p>{isFetching ? 'Loading' : error ? 'Failed' : 'Loaded'}</p>
      <button onClick={() => void refetch()}>Refetch</button>
      <button onClick={() => void fetchNextPage()}>Load older</button>
      <DeleteThread threadId={threadId} onDeleted={onDeleted} />
    </>
  );
}

function DeleteThread({ threadId, onDeleted }: { threadId: string; onDeleted?: () => void }) {
  const { mutate } = useDeleteThread(onDeleted && { queryOptions: { onSuccess: onDeleted } });
  return <button onClick={() => mutate({ threadId, agentId: 'agent-1' })}>Delete</button>;
}

let shown: { isKept: boolean; ids: string[] | undefined } | undefined;
const NOTHING = { isKept: false, ids: undefined };

let historyRequests: string[] = [];

/** Answers the thread's history once `gate` settles, or right away without one. */
const serveHistory = (
  history: (string | MastraDBMessage)[],
  { gate, hasMore = false }: { gate?: Promise<unknown>; hasMore?: boolean } = {},
) =>
  server.use(
    http.get(`${THREAD_URL}/messages`, async ({ request }) => {
      historyRequests.push(request.url);
      await gate;
      const messages = history.map(entry => (typeof entry === 'string' ? message(entry) : entry));
      return HttpResponse.json({ messages, hasMore });
    }),
  );
const holdHistory = () => server.use(http.get(`${THREAD_URL}/messages`, () => delay('infinite')));
const refuseHistory = (status: number) =>
  server.use(http.get(`${THREAD_URL}/messages`, () => HttpResponse.json({ error: 'no' }, { status })));

function renderApp(defaultOptions?: DefaultOptions) {
  const queryClient = new QueryClient({ defaultOptions });
  let headers: Record<string, string> = {};
  const app = (page: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <MastraReactProvider baseUrl={TEST_BASE_URL} headers={headers}>
        {page}
      </MastraReactProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(app(null));
  const show = async (thread: ThreadProps, status: string) => {
    rerender(app(<Thread {...thread} />));
    await screen.findByText(status);
  };
  const leave = async (page: ReactNode = <p>Elsewhere</p>) => {
    rerender(app(page));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  };
  return {
    queryClient,
    show,
    leave,
    /** The app's session was renewed, so it talks to the server through a new client from the next render on. */
    renewSession: () => {
      headers = { authorization: 'renewed' };
    },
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
    historyRequests = [];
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
      expect(historyRequests).toHaveLength(1);

      const history = Promise.withResolvers<void>();
      serveHistory(['m1', 'm2', 'm3'], { gate: history.promise });
      await show({}, 'Loading');
      expect(shown).toEqual({ isKept: true, ids: ['m1', 'm2'] });

      history.resolve();
      await show({}, 'Loaded');
      expect(shown).toEqual({ isKept: false, ids: ['m1', 'm2', 'm3'] });
      expect(historyRequests).toHaveLength(2);
    });

    it('opens on its newest messages after older ones were read', async () => {
      const { show, leave, reopen } = renderApp();
      serveHistory(['newest'], { hasMore: true });
      await show({}, 'Loaded');
      serveHistory(['older']);
      screen.getByRole('button', { name: 'Load older' }).click();
      await waitFor(() => expect(shown?.ids).toHaveLength(2));
      await leave();
      await reopen();
      expect(shown).toEqual({ isKept: true, ids: ['newest'] });
    });

    it('still opens on it as kept after a visit too short for its history to load', async () => {
      const { show, visit, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();

      const history = Promise.withResolvers<void>();
      serveHistory(['late'], { gate: history.promise });
      await show({}, 'Loading');
      history.resolve();
      await leave();
      await reopen();
      expect(shown).toEqual({ isKept: true, ids: ['m1'] });
    });

    it('leaves out what the chat hides', async () => {
      const { visit, reopen } = renderApp();
      const feedback = message('feedback');
      feedback.content.metadata = { completionResult: { passed: false, suppressFeedback: true } };
      serveHistory(['m1', feedback]);
      await visit();
      await reopen();
      expect(shown).toEqual({ isKept: true, ids: ['m1'] });
    });

    it('shows nothing when the agent has no memory anymore', async () => {
      const { visit, show } = renderApp();
      serveHistory(['m1']);
      await visit();
      await show({ memory: false }, 'Loaded');
      expect(shown).toEqual(NOTHING);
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
    it('keeps what the server has once the run is over, asked for the same way', async () => {
      const { show, leave, reopen } = renderApp();
      serveHistory(['m1']);
      const thread = () => ({ requestContext: { tenant: 'b' } });
      await show(thread(), 'Loaded');
      await show({ ...thread(), isRunning: true }, 'Loaded');
      await show(thread(), 'Loaded');
      serveHistory(['m1', 'question', 'reply']);
      await leave();
      expect(historyRequests).toHaveLength(2);
      expect(historyRequests[1]).toBe(historyRequests[0]);
      await reopen(thread());
      expect(shown).toEqual({ isKept: true, ids: ['m1', 'question', 'reply'] });
    });

    it('keeps nothing of a run still going, and asks for nothing', async () => {
      const { show, visit, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();
      await show({}, 'Loaded');
      await show({ isRunning: true }, 'Loaded');
      await leave();
      expect(historyRequests).toHaveLength(2);
      await reopen();
      expect(shown).toEqual(NOTHING);
    });

    it('keeps nothing of a run started before the history was in', async () => {
      const { show, visit, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();
      const history = Promise.withResolvers<void>();
      serveHistory(['m1'], { gate: history.promise });
      await show({}, 'Loading');
      await show({ isRunning: true }, 'Loading');
      history.resolve();
      await leave();
      await reopen();
      expect(shown).toEqual(NOTHING);
    });

    it('still knows of the run after the session was renewed', async () => {
      const { show, leave, reopen, renewSession } = renderApp();
      serveHistory(['m1']);
      await show({}, 'Loaded');
      await show({ isRunning: true }, 'Loaded');
      await show({}, 'Loaded');
      serveHistory(['m1', 'question', 'reply']);
      renewSession();
      await show({}, 'Loaded');
      await leave();
      await reopen();
      expect(shown).toEqual({ isKept: true, ids: ['m1', 'question', 'reply'] });
    });

    it('still knows of the run after the request context changed', async () => {
      const { show, leave, reopen } = renderApp();
      const requestContext = { tenant: 'b' };
      serveHistory(['m1']);
      await show({}, 'Loaded');
      await show({ isRunning: true }, 'Loaded');
      await show({ requestContext, isRunning: true }, 'Loading');
      await screen.findByText('Loaded');
      await leave();
      await reopen({ requestContext });
      expect(shown).toEqual(NOTHING);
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
      holdHistory();
      screen.getByRole('button', { name: 'Refetch' }).click();
      await screen.findByText('Loading');
      expect(shown).toEqual(NOTHING);
    });

    it.each([403, 404])('keeps nothing of it after a %i', async status => {
      const { show, visit, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();
      refuseHistory(status);
      await show({}, 'Failed');
      await leave();
      await reopen();
      expect(shown).toEqual(NOTHING);
    });

    it('keeps nothing of it when the reader leaves while it is asked again', async () => {
      const { show, visit, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();
      refuseHistory(404);
      await show({}, 'Failed');
      const history = Promise.withResolvers<void>();
      serveHistory(['m1'], { gate: history.promise });
      screen.getByRole('button', { name: 'Refetch' }).click();
      await screen.findByText('Loading');
      history.resolve();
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
    // The app's own `onSuccess` replaces the hook's.
    const deleteShownThread = async (onDeleted: () => void) => {
      server.use(http.delete(THREAD_URL, () => HttpResponse.json({ result: 'ok' })));
      screen.getByRole('button', { name: 'Delete' }).click();
      await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    };

    it('leaves a chat open on it alone, and never shows its messages again once that closes', async () => {
      const { show, visit, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();
      const onDeleted = vi.fn();
      await show({ onDeleted }, 'Loaded');
      await deleteShownThread(onDeleted);
      await show({}, 'Loaded');
      expect(shown).toEqual({ isKept: false, ids: ['m1'] });
      expect(historyRequests).toHaveLength(2);
      await leave();
      await reopen();
      expect(shown).toEqual(NOTHING);
    });

    it('never shows its messages again when its history was still on its way', async () => {
      const { show, leave, reopen } = renderApp();
      const history = Promise.withResolvers<void>();
      serveHistory(['m1'], { gate: history.promise });
      const onDeleted = vi.fn();
      await show({ onDeleted }, 'Loading');
      await deleteShownThread(onDeleted);
      history.resolve();
      await screen.findByText('Loaded');
      await leave();
      await reopen();
      expect(shown).toEqual(NOTHING);
    });

    it('never shows its messages again when it was closed by then', async () => {
      const { visit, leave, reopen } = renderApp();
      serveHistory(['m1']);
      await visit();
      const onDeleted = vi.fn();
      await leave(<DeleteThread threadId="a" onDeleted={onDeleted} />);
      await deleteShownThread(onDeleted);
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

    it('does not take a run in one thread for a run in the next', async () => {
      const { show, leave, reopen } = renderApp();
      serveHistory(['of a']);
      await show({}, 'Loaded');
      await show({ isRunning: true }, 'Loaded');
      serveHistory(['of b']);
      // `useChat` says the run is over one render after the thread changes.
      await show({ threadId: 'b', isRunning: true }, 'Loading');
      await show({ threadId: 'b' }, 'Loaded');
      await leave();
      expect(historyRequests).toHaveLength(2);
      await reopen({ threadId: 'b' });
      expect(shown).toEqual({ isKept: true, ids: ['of b'] });
    });
  });
});
