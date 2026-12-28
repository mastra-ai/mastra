// @vitest-environment jsdom
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { TEST_BASE_URL } from '../../../test/render';
import { useDeleteThread } from '../../memory/use-memory';
import { useAgentMessages } from '../use-agent-messages';
import { useAgentThreadPreview } from '../use-agent-thread-preview';

const THREAD_URL = `${TEST_BASE_URL}/api/memory/threads/:threadId`;

const message = (id: string, metadata?: Record<string, unknown>): MastraDBMessage => ({
  id,
  role: 'user',
  createdAt: new Date(1700000000000),
  content: { format: 2, parts: [{ type: 'text', text: id }], metadata },
});
const reply = (id: string, runId: string): MastraDBMessage => ({ ...message(id, { runId }), role: 'assistant' });

interface ThreadProps {
  threadId?: string;
  agentId?: string;
  requestContext?: Record<string, unknown>;
  memory?: boolean;
  /** What `useChat` holds on top of the history it started from. */
  said?: MastraDBMessage[];
  activeRunId?: string;
}

const NOTHING_SAID: MastraDBMessage[] = [];

/** A thread as an app shows it. */
function Thread({
  threadId = 'a',
  agentId = 'agent-1',
  requestContext,
  memory = true,
  said = NOTHING_SAID,
  activeRunId,
}: ThreadProps) {
  const thread = { threadId, agentId, requestContext };
  const history = useAgentMessages({ ...thread, memory });
  const { mutate: deleteThread } = useDeleteThread();
  const { messages, isPreview } = useAgentThreadPreview({
    ...thread,
    isHistoryLoading: history.isLoading,
    messages: [...(history.data?.messages ?? []), ...said],
    activeRunId,
  });
  commits.push({ isPreview, ids: messages.map(({ id }) => id) });
  return (
    <>
      <p>{history.isLoading ? 'Loading' : history.error ? 'Failed' : 'Loaded'}</p>
      <button onClick={() => deleteThread({ threadId, agentId })}>Delete</button>
      <button onClick={() => void history.refetch()}>Retry</button>
    </>
  );
}

let commits: { isPreview: boolean; ids: string[] }[] = [];
const shown = () => commits.at(-1);

const serveHistory = (...messages: MastraDBMessage[]) =>
  server.use(http.get(`${THREAD_URL}/messages`, () => HttpResponse.json({ messages, hasMore: false })));
const holdHistory = () => server.use(http.get(`${THREAD_URL}/messages`, () => delay('infinite')));
const refuseHistory = (status: number) =>
  server.use(http.get(`${THREAD_URL}/messages`, () => HttpResponse.json({ error: 'no' }, { status })));

function renderApp() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const app = (page: ReactNode, connection?: Connection) => (
    <QueryClientProvider client={queryClient}>
      <MastraReactProvider baseUrl={TEST_BASE_URL} {...connection}>
        {page}
      </MastraReactProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(app(null));
  return {
    queryClient,
    open: async (thread: ThreadProps = {}, { status = 'Loading', ...connection }: OpenOptions = {}) => {
      commits = [];
      rerender(app(<Thread {...thread} />, connection));
      await screen.findByText(status);
    },
    /** Closes the thread the way navigation does: loaded history is gone before it opens again. */
    leave: async () => {
      rerender(app(<p>Elsewhere</p>));
      await waitFor(() =>
        expect(queryClient.getQueryCache().findAll({ queryKey: ['memory', 'messages'], fetchStatus: 'idle' })).toEqual(
          [],
        ),
      );
    },
  };
}

type Connection = Pick<ComponentProps<typeof MastraReactProvider>, 'headers' | 'customFetch'>;

interface OpenOptions extends Connection {
  status?: 'Loading' | 'Loaded' | 'Failed';
}

const LOADED: OpenOptions = { status: 'Loaded' };

describe('useAgentThreadPreview', () => {
  beforeEach(() => server.resetHandlers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  describe('when a thread is opened again', () => {
    it('shows its last page as it was left, without what the server has not stored', async () => {
      const { open, leave } = renderApp();
      const stored = Array.from({ length: 45 }, (_, i) => message(`m${i}`));
      serveHistory(...stored.slice(0, 44));
      const said = [stored[44]!, message('failure', { status: 'error' }), message('unsent', { status: 'pending' })];
      await open({ said }, LOADED);
      expect(shown()?.isPreview).toBe(false);
      await leave();

      holdHistory();
      await open();
      expect(commits[0]).toEqual({ isPreview: true, ids: stored.slice(-40).map(({ id }) => id) });
    });

    it('hands over to the live messages once its history has loaded', async () => {
      const { open, leave } = renderApp();
      serveHistory(message('old'));
      await open({}, LOADED);
      await leave();

      serveHistory(message('old'), message('new'));
      await open({}, LOADED);
      await waitFor(() => expect(shown()).toEqual({ isPreview: false, ids: ['old', 'new'] }));
    });

    it('still has its preview after a visit too short for its history to load', async () => {
      const { open, leave } = renderApp();
      serveHistory(message('m1'));
      await open({}, LOADED);
      await leave();

      holdHistory();
      await open();
      await leave();
      await open();
      expect(shown()).toEqual({ isPreview: true, ids: ['m1'] });
    });
  });

  describe('when a thread is visited again and again', () => {
    it('keeps it for five minutes from the last visit, not the first', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { open, leave } = renderApp();
      serveHistory(message('m1'));
      await open({}, LOADED);
      await leave();
      vi.advanceTimersByTime(4 * 60_000);
      await open({}, LOADED);
      await leave();
      vi.advanceTimersByTime(4 * 60_000);

      holdHistory();
      await open();
      expect(shown()).toEqual({ isPreview: true, ids: ['m1'] });
    });
  });

  describe('when messages arrive before history', () => {
    it('adds them under the preview, once', async () => {
      const { open, leave } = renderApp();
      serveHistory(message('m1'));
      await open({}, LOADED);
      await leave();

      holdHistory();
      await open({ said: [message('m1'), message('m2')] });
      expect(shown()).toEqual({ isPreview: true, ids: ['m1', 'm2'] });
    });
  });

  describe('when a run was still going as the reader left', () => {
    it.each([
      ['its question and replies', [message('q2'), reply('a2', 'run-2'), message('aside'), reply('a3', 'run-2')]],
      ['its question, not answered yet', [message('q2')]],
    ])('leaves out %s, which its stream sends again', async (_, said) => {
      const { open, leave } = renderApp();
      serveHistory(message('q1'), reply('a1', 'run-1'));
      await open({ said, activeRunId: 'run-2' }, LOADED);
      await leave();

      holdHistory();
      await open();
      expect(shown()?.ids).toEqual(['q1', 'a1']);
    });
  });

  describe('when the agent has no memory', () => {
    it('never shows a preview, as no history is coming', async () => {
      const { open, leave } = renderApp();
      serveHistory(message('m1'));
      await open({}, LOADED);
      await leave();

      await open({ memory: false }, LOADED);
      expect(commits.some(({ isPreview }) => isPreview)).toBe(false);
    });
  });

  describe('when the server refuses the thread', () => {
    it.each([403, 404])('takes its messages down on a %i, for the next visits too', async status => {
      const { open, leave } = renderApp();
      serveHistory(message('m1'));
      await open({}, LOADED);
      await leave();

      refuseHistory(status);
      await open({}, { status: 'Failed' });
      await waitFor(() => expect(shown()).toEqual({ isPreview: false, ids: [] }));
      await leave();

      holdHistory();
      await open();
      expect(shown()).toEqual({ isPreview: false, ids: [] });
    });

    it('does not bring its messages back while the history is asked for again', async () => {
      const { open, leave } = renderApp();
      serveHistory(message('m1'));
      await open({}, LOADED);
      await leave();
      refuseHistory(403);
      await open({}, { status: 'Failed' });

      holdHistory();
      commits = [];
      screen.getByRole('button', { name: 'Retry' }).click();
      await screen.findByText('Loading');
      expect(commits.some(({ isPreview }) => isPreview)).toBe(false);
      await leave();
      await open();
      expect(shown()).toEqual({ isPreview: false, ids: [] });
    });
  });

  describe('when the thread was deleted', () => {
    it('never shows its messages again, only those of a thread made since under the same id', async () => {
      server.use(http.delete(THREAD_URL, () => HttpResponse.json({ result: 'ok' })));
      const { open, leave, queryClient } = renderApp();
      serveHistory(message('m1'));
      await open({}, LOADED);
      await leave();
      await open({}, LOADED);
      screen.getByRole('button', { name: 'Delete' }).click();
      await waitFor(() => expect(queryClient.getMutationCache().getAll()[0]?.state.status).toBe('success'));
      await leave();

      serveHistory(message('n1'));
      await open({}, LOADED);
      expect(commits.some(({ isPreview }) => isPreview)).toBe(false);
      await leave();

      holdHistory();
      await open();
      expect(shown()).toEqual({ isPreview: true, ids: ['n1'] });
    });
  });

  describe('when the cache is cleared with the thread still open, as on sign-out', () => {
    it('does not keep the messages as the thread closes', async () => {
      const { open, leave, queryClient } = renderApp();
      serveHistory(message('m1'));
      await open({}, LOADED);
      holdHistory();
      queryClient.clear();
      await leave();

      await open();
      expect(shown()).toEqual({ isPreview: false, ids: [] });
    });
  });

  describe('when the app makes its client again for the same caller', () => {
    it('still has its preview', async () => {
      const { open, leave } = renderApp();
      serveHistory(message('m1'));
      await open({}, { ...LOADED, customFetch: (...request) => fetch(...request) });
      await leave();

      holdHistory();
      await open({}, { customFetch: (...request) => fetch(...request) });
      expect(shown()).toEqual({ isPreview: true, ids: ['m1'] });
    });
  });

  describe('when something else is opened', () => {
    it.each<[string, ThreadProps, OpenOptions]>([
      ['another thread', { threadId: 'b' }, {}],
      ['another agent', { agentId: 'agent-2' }, {}],
      ['another request context', { requestContext: { tenant: 'b' } }, {}],
      ['the thread as someone else', {}, { headers: { Authorization: 'Bearer b' } }],
    ])('shows nothing of the thread in %s', async (_, thread, options) => {
      const { open, leave } = renderApp();
      serveHistory(message('m1'));
      await open({}, { ...LOADED, headers: { Authorization: 'Bearer a' } });
      await leave();

      holdHistory();
      await open(thread, { headers: { Authorization: 'Bearer a' }, ...options });
      expect(shown()).toEqual({ isPreview: false, ids: [] });
    });
  });
});
