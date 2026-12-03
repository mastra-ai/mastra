// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { useQuery } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { forwardRef } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionView } from '../../chat/components/SessionView';
import { SessionHostContext } from '../../chat/context/SessionHostContext';
import type { SessionHost, SessionHostData, SessionLinkProps } from '../../chat/context/SessionHostContext';
import { useChatSessionActions } from '../../chat/context/useChatSessionActions';
import { OverlaysProvider } from '../../chat/overlays';
import { ManagedAgentSessionProvider } from '../ManagedAgentSessionProvider';
import type { ManagedAgentThreadSource } from '../ManagedAgentSessionProvider';
import { hostThread, newThread, notesThread } from './fixtures/memory-threads';
import type { StoredThread, ThreadPatch } from './fixtures/memory-threads';
import { SidebarProvider } from '@/ds/components/Sidebar';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

// jsdom has no layout, so it ships no scrollIntoView; the slash-command menu calls it.
Element.prototype.scrollIntoView = () => {};

const AGENT = 'coder';
const RESOURCE = 'user-1';
const THREAD = 'thread-1';
const AGENT_URL = `${TEST_BASE_URL}/api/agents/${AGENT}`;

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

const question: MastraDBMessage = {
  id: 'm1',
  role: 'user',
  createdAt: at(0),
  threadId: THREAD,
  resourceId: RESOURCE,
  content: { format: 2, parts: [{ type: 'text', text: 'Write the notes file' }] },
};

const awaitingApproval: MastraDBMessage = {
  id: 'm2',
  role: 'assistant',
  createdAt: at(1),
  threadId: THREAD,
  resourceId: RESOURCE,
  content: {
    format: 2,
    parts: [
      {
        type: 'tool-invocation',
        toolInvocation: { state: 'call', toolCallId: 'call-1', toolName: 'writeFile', args: { path: 'notes.md' } },
      },
    ],
    metadata: {
      pendingToolApprovals: {
        'call-1': { toolCallId: 'call-1', toolName: 'writeFile', args: { path: 'notes.md' } },
      },
    },
  },
};

function useStaticQuery<T>(key: string, data: T) {
  return useQuery({ queryKey: ['test-host', key], queryFn: () => data });
}

const data: SessionHostData = {
  useProject: () => useStaticQuery('project', undefined),
  useProjects: () => useStaticQuery('projects', []),
  useProjectSettings: () => useStaticQuery('settings', undefined),
  useViewer: () => useStaticQuery('viewer', { authEnabled: false }),
  useUserSession: () =>
    useQuery({ queryKey: ['test-host', 'session'], queryFn: () => Promise.reject(new Error('none')), enabled: false }),
  useSessionList: () => useStaticQuery('sessions', { workspaces: [], userSessions: [] }),
  createUserSession: () => Promise.reject(new Error('not used')),
  answerParkedApproval: () => Promise.resolve(),
  onSessionTitleChanged: () => Promise.resolve(),
  invalidateSessions: () => Promise.resolve(),
};

const TestLink = forwardRef<HTMLAnchorElement, SessionLinkProps>(function TestLink({ returnHere: _, ...props }, ref) {
  return <a ref={ref} {...props} />;
});

const host: SessionHost = {
  factoryProjectId: undefined,
  sessionId: undefined,
  threadId: THREAD,
  draftSessionId: undefined,
  routeKind: 'user-thread',
  location: { pathname: `/sessions/${THREAD}`, search: '', state: null },
  LinkComponent: TestLink,
  navigate: vi.fn(),
  links: {
    settings: section => `/settings/${section}`,
    thread: ({ threadId }) => `/sessions/${threadId}`,
    userThread: threadId => `/sessions/${threadId}`,
    newUserSession: () => '/sessions/new',
    channelThread: threadId => `/sessions/${threadId}`,
    knowledgePage: pageId => `/knowledge/${pageId}`,
    project: projectId => `/projects/${projectId}`,
    card: id => `/cards/${id}`,
    workItemBoard: () => '/board',
  },
  data,
};

function serveThread(history: MastraDBMessage[]) {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const requests: { path: string; body: unknown }[] = [];
  const record = async (path: string, request: Request) => {
    requests.push({ path, body: await request.json() });
  };
  server.use(
    http.post(
      `${AGENT_URL}/threads/subscribe`,
      () =>
        new HttpResponse(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    ),
    http.post(`${AGENT_URL}/send-message`, async ({ request }) => {
      await record('send-message', request);
      return HttpResponse.json({ runId: 'run-1', signal: { id: 'signal-1' } });
    }),
    http.post(`${AGENT_URL}/stream`, async ({ request }) => {
      await record('stream', request);
      return new HttpResponse(null, { status: 500 });
    }),
    http.post(`${AGENT_URL}/send-tool-approval`, async ({ request }) => {
      await record('send-tool-approval', request);
      return HttpResponse.json({ accepted: true, runId: 'run-0', toolCallId: 'call-1' });
    }),
    http.get(`${AGENT_URL}/threads/:threadId/objective`, () => HttpResponse.json({})),
    http.get(`${TEST_BASE_URL}/web/config/models`, () => HttpResponse.json({ models: [] })),
    http.get(`${TEST_BASE_URL}/api/memory/threads`, () =>
      HttpResponse.json({
        threads: [{ id: THREAD, title: 'Notes', resourceId: RESOURCE }],
        total: 1,
        page: 0,
        perPage: 100,
        hasMore: false,
      }),
    ),
  );
  serveStoredThread(notesThread);
  const emit = async (chunk: unknown) => {
    await act(async () => {
      stream?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
    });
  };
  const ready = async () => {
    await waitFor(() => expect(stream).toBeDefined());
    await emit({ type: 'thread-history', runId: '', from: 'AGENT', payload: { messages: history, hasMore: false } });
  };
  return { emit, ready, requests };
}

/**
 * Serves one memory thread the way the server keeps it: an update replaces its metadata and later
 * reads return it. Reads wait for `loaded` when given, to send or pick before the thread arrives.
 */
function serveStoredThread(
  thread: StoredThread,
  {
    loaded,
    saved,
  }: { loaded?: Promise<void>; /** Holds each metadata write until it settles. */ saved?: Promise<void> } = {},
) {
  let stored = thread;
  const patches: ThreadPatch[] = [];
  const url = `${TEST_BASE_URL}/api/memory/threads/${thread.id}`;
  server.use(
    http.get(url, async () => {
      await loaded;
      return HttpResponse.json(stored);
    }),
    http.patch<never, ThreadPatch>(url, async ({ request }) => {
      const patch = await request.json();
      patches.push(patch);
      await saved;
      stored = { ...stored, metadata: patch.metadata ?? stored.metadata };
      return HttpResponse.json(stored);
    }),
  );
  return { patches };
}

interface SessionOptions {
  onActivityChange?: (threadId: string, status: string | undefined) => void;
  beforeFirstSend?: () => Promise<void>;
  sessionHost?: SessionHost;
  threadSource?: ManagedAgentThreadSource;
}

function renderSession(children?: ReactNode, options?: SessionOptions) {
  return renderWithProviders(sessionTree(children, options));
}

/** The session a route renders; rerender it with other options to move the same provider to another route. */
function sessionTree(
  children: ReactNode = <SessionView emptyState={<p>No messages yet</p>} />,
  {
    onActivityChange,
    beforeFirstSend,
    sessionHost = host,
    threadSource = sessionHost.threadId
      ? { threadId: sessionHost.threadId, resourceId: RESOURCE }
      : { resourceId: RESOURCE },
  }: SessionOptions = {},
) {
  return (
    <SessionHostContext.Provider value={sessionHost}>
      <SidebarProvider>
        <OverlaysProvider>
          <ManagedAgentSessionProvider
            agentId={AGENT}
            {...threadSource}
            baseUrl={TEST_BASE_URL}
            onActivityChange={onActivityChange}
            beforeFirstSend={beforeFirstSend}
          >
            {children}
          </ManagedAgentSessionProvider>
        </OverlaysProvider>
      </SidebarProvider>
    </SessionHostContext.Provider>
  );
}

describe('ManagedAgentSessionProvider', () => {
  it('shows the stored thread and the tool call waiting on approval', async () => {
    const thread = serveThread([question, awaitingApproval]);
    renderSession();
    await thread.ready();

    expect(await screen.findByText('Write the notes file')).toBeTruthy();
    expect(await screen.findByRole('button', { name: /approve/i })).toBeTruthy();
  });

  it('reports the thread as waiting on you while a tool call needs approval', async () => {
    const thread = serveThread([question, awaitingApproval]);
    const activity = vi.fn();
    renderSession(undefined, { onActivityChange: activity });
    await thread.ready();

    await waitFor(() => expect(activity).toHaveBeenLastCalledWith(THREAD, 'ready'));
  });

  it('approves the waiting tool call through the agent', async () => {
    const user = userEvent.setup();
    const thread = serveThread([question, awaitingApproval]);
    renderSession();
    await thread.ready();

    await user.click(await screen.findByRole('button', { name: /approve/i }));

    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-tool-approval'));
    expect(thread.requests.find(request => request.path === 'send-tool-approval')?.body).toMatchObject({
      toolCallId: 'call-1',
      approved: true,
      threadId: THREAD,
    });
  });

  it('sends a message on the thread and streams the reply', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    renderSession();
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, 'Hello there{Enter}');

    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
    expect(thread.requests[0]?.body).toMatchObject({ resourceId: RESOURCE, threadId: THREAD });

    await thread.emit({ type: 'start', runId: 'run-1', from: 'AGENT', payload: {} });
    await thread.emit({ type: 'text-start', runId: 'run-1', from: 'AGENT', payload: { id: 't1' } });
    await thread.emit({ type: 'text-delta', runId: 'run-1', from: 'AGENT', payload: { id: 't1', text: 'Hi, ready.' } });
    await thread.emit({ type: 'finish', runId: 'run-1', from: 'AGENT', payload: { stepResult: { reason: 'stop' } } });

    expect(await screen.findByText('Hi, ready.')).toBeTruthy();
  });

  it('runs the host hook before the message that starts the thread', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    const sentBefore: number[] = [];
    renderSession(undefined, {
      beforeFirstSend: async () => {
        sentBefore.push(thread.requests.length);
      },
    });
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, 'Start the card{Enter}');

    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
    expect(sentBefore).toEqual([0]);
  });

  it('leaves a thread that already has messages alone', async () => {
    const user = userEvent.setup();
    const thread = serveThread([question]);
    const hook = vi.fn(() => Promise.resolve());
    renderSession(undefined, { beforeFirstSend: hook });
    await thread.ready();
    await screen.findByText('Write the notes file');

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, 'More{Enter}');

    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
    expect(hook).not.toHaveBeenCalled();
  });

  it('leaves a thread whose history could not be read alone', async () => {
    const user = userEvent.setup();
    serveThread([]);
    let subscribes = 0;
    server.use(
      http.post(`${AGENT_URL}/threads/subscribe`, () => {
        subscribes += 1;
        return HttpResponse.json({ error: 'storage unavailable' }, { status: 500 });
      }),
    );
    const hook = vi.fn(() => Promise.resolve());
    renderSession(undefined, { beforeFirstSend: hook });
    await screen.findByText(/Failed to load messages/);

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    const subscribesBeforeSend = subscribes;
    await user.type(composer, 'More{Enter}');

    // The send subscribes again; the hook would have run before it.
    await waitFor(() => expect(subscribes).toBeGreaterThan(subscribesBeforeSend));
    expect(hook).not.toHaveBeenCalled();
  });

  it('stores the thinking level on the thread and sends the thread model with it', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    const { patches } = serveStoredThread({
      ...notesThread,
      metadata: { sessionModel: { modelId: 'anthropic/claude-sonnet-4-5' } },
    });
    renderSession();
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, '/think high{Enter}');
    await waitFor(() =>
      expect(patches[0]).toMatchObject({
        metadata: { sessionModel: { modelId: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high' } },
      }),
    );

    await user.type(composer, 'Ship it{Enter}');
    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
    const sent = JSON.stringify(thread.requests.find(request => request.path === 'send-message')?.body);
    expect(sent).toContain('"model":"anthropic/claude-sonnet-4-5"');
    expect(sent).toContain('"providerOptions":{"anthropic"');
  });

  it('keeps the rest of the thread metadata when the thinking level changes on a thread past the first page', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    server.use(
      // The open thread is not on the first page of the list.
      http.get(`${TEST_BASE_URL}/api/memory/threads`, () =>
        HttpResponse.json({ threads: [], total: 150, page: 0, perPage: 100, hasMore: true }),
      ),
    );
    const { patches } = serveStoredThread({
      ...notesThread,
      metadata: { boardCardId: 'card-7', sessionModel: { modelId: 'anthropic/claude-sonnet-4-5' } },
    });
    renderSession();
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, '/think high{Enter}');

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].metadata).toEqual({
      boardCardId: 'card-7',
      sessionModel: { modelId: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high' },
    });
  });

  it('sends with the thread model even when the message goes out before the thread has loaded', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    let releaseThread = () => {};
    const threadLoaded = new Promise<void>(resolve => {
      releaseThread = resolve;
    });
    serveStoredThread(
      { ...notesThread, metadata: { sessionModel: { modelId: 'anthropic/claude-sonnet-4-5' } } },
      { loaded: threadLoaded },
    );
    renderSession();
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, 'Ship it{Enter}');
    releaseThread();

    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
    const sent = JSON.stringify(thread.requests.find(request => request.path === 'send-message')?.body);
    expect(sent).toContain('"model":"anthropic/claude-sonnet-4-5"');
  });

  it('keeps the thread model when the thinking level changes before the thread has loaded', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    let releaseThread = () => {};
    const threadLoaded = new Promise<void>(resolve => {
      releaseThread = resolve;
    });
    const { patches } = serveStoredThread(
      { ...notesThread, metadata: { sessionModel: { modelId: 'anthropic/claude-sonnet-4-5' } } },
      { loaded: threadLoaded },
    );
    renderSession();
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, '/think high{Enter}');
    releaseThread();

    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].metadata).toEqual({
      sessionModel: { modelId: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high' },
    });
  });

  it('shows observational memory budgets and phase from the stream', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    renderSession();
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, 'Hello there{Enter}');
    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));

    await thread.emit({ type: 'start', runId: 'run-1', from: 'AGENT', payload: {} });
    await thread.emit({
      type: 'data-om-status',
      data: {
        windows: {
          active: { messages: { tokens: 1200, threshold: 30000 }, observations: { tokens: 0, threshold: 40000 } },
          buffered: { observations: { status: 'idle' }, reflection: { status: 'idle' } },
        },
      },
    });
    expect(
      await screen.findByRole('button', { name: /^Memory budgets: Message window until next observation/ }),
    ).toBeTruthy();

    await thread.emit({ type: 'data-om-observation-start', data: { cycleId: 'c1', operationType: 'observation' } });
    expect(
      await screen.findByRole('button', { name: /^Memory budgets: Saving the message window to memory,/ }),
    ).toBeTruthy();
  });

  it('stores the first message of a new session on the thread the draft created', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    serveStoredThread(newThread);
    server.use(http.post(`${TEST_BASE_URL}/api/memory/threads`, () => HttpResponse.json(newThread)));
    const draftHost: SessionHost = {
      ...host,
      threadId: undefined,
      routeKind: 'draft',
      location: { pathname: '/sessions/new', search: '', state: null },
    };
    renderSession(undefined, { sessionHost: draftHost });

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await user.type(composer, 'Start the notes{Enter}');

    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
    expect(thread.requests.map(request => request.path)).not.toContain('stream');
    expect(thread.requests.find(request => request.path === 'send-message')?.body).toMatchObject({
      resourceId: RESOURCE,
      threadId: newThread.id,
    });
  });

  describe('on a draft whose host creates the thread', () => {
    const draftHost: SessionHost = {
      ...host,
      threadId: undefined,
      routeKind: 'draft',
      location: { pathname: '/sessions/new', search: '', state: null },
    };
    const createHostThread = () =>
      vi.fn(() => Promise.resolve({ id: hostThread.id, resourceId: hostThread.resourceId }));
    const sentMessages = (thread: ReturnType<typeof serveThread>) =>
      thread.requests.filter(request => request.path === 'send-message');
    const draftComposer = async () =>
      within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');

    it('sends the first message to the thread and resource the host created', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      serveStoredThread(hostThread);
      let createdByClient = false;
      server.use(
        http.post(`${TEST_BASE_URL}/api/memory/threads`, () => {
          createdByClient = true;
          return HttpResponse.json({ error: 'unexpected' }, { status: 500 });
        }),
      );
      const createThread = createHostThread();
      renderSession(undefined, { sessionHost: draftHost, threadSource: { createThread } });

      await user.type(await draftComposer(), 'Start the notes{Enter}');

      await waitFor(() => expect(sentMessages(thread)).toHaveLength(1));
      expect(createThread).toHaveBeenCalledOnce();
      expect(createdByClient).toBe(false);
      expect(sentMessages(thread)[0]?.body).toMatchObject({
        resourceId: hostThread.resourceId,
        threadId: hostThread.id,
      });
    });

    it('runs the first message on the model the host saved on the thread', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      const { patches } = serveStoredThread({
        ...hostThread,
        metadata: { ...hostThread.metadata, sessionModel: { modelId: 'openai/gpt-6.2-sol' } },
      });
      renderSession(undefined, { sessionHost: draftHost, threadSource: { createThread: createHostThread() } });

      await user.type(await draftComposer(), 'Start the notes{Enter}');

      await waitFor(() => expect(sentMessages(thread)).toHaveLength(1));
      expect(JSON.stringify(sentMessages(thread)[0]?.body)).toContain('"model":"openai/gpt-6.2-sol"');
      expect(patches).toEqual([]);
    });

    it('runs the first message on the model and thinking level picked before it, and keeps them on the new thread', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      const { patches } = serveStoredThread(hostThread);
      renderSession(undefined, { sessionHost: draftHost, threadSource: { createThread: createHostThread() } });

      const composer = await draftComposer();
      await user.type(composer, '/model anthropic/claude-sonnet-4-5{Enter}');
      await user.type(composer, '/think high{Enter}');
      await user.type(composer, 'Start the notes{Enter}');

      await waitFor(() => expect(sentMessages(thread)).toHaveLength(1));
      const sent = JSON.stringify(sentMessages(thread)[0]?.body);
      expect(sent).toContain('"model":"anthropic/claude-sonnet-4-5"');
      expect(sent).toContain('"providerOptions":{"anthropic"');
      expect(patches).toEqual([
        {
          resourceId: hostThread.resourceId,
          metadata: {
            owner: 'user-1',
            sessionModel: { modelId: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high' },
          },
        },
      ]);
    });

    it('keeps the model the host saved when only a thinking level is picked before the first message', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      const { patches } = serveStoredThread({
        ...hostThread,
        metadata: { ...hostThread.metadata, sessionModel: { modelId: 'anthropic/claude-sonnet-4-5' } },
      });
      renderSession(undefined, { sessionHost: draftHost, threadSource: { createThread: createHostThread() } });

      const composer = await draftComposer();
      await user.type(composer, '/think high{Enter}');
      await user.type(composer, 'Start the notes{Enter}');

      await waitFor(() => expect(sentMessages(thread)).toHaveLength(1));
      const sent = JSON.stringify(sentMessages(thread)[0]?.body);
      expect(sent).toContain('"model":"anthropic/claude-sonnet-4-5"');
      expect(sent).toContain('"providerOptions":{"anthropic"');
      expect(patches).toEqual([
        {
          resourceId: hostThread.resourceId,
          metadata: {
            owner: 'user-1',
            sessionModel: { modelId: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high' },
          },
        },
      ]);
    });

    it.each([
      ['the picked model could not be stored', 'model write'],
      ['the message could not be sent', 'send'],
    ] as const)('sends again to the same thread when %s', async (_, failing) => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      const { patches } = serveStoredThread(hostThread);
      const unavailable = () => HttpResponse.json({ error: 'storage unavailable' }, { status: 503 });
      server.use(
        failing === 'model write'
          ? http.patch(`${TEST_BASE_URL}/api/memory/threads/${hostThread.id}`, unavailable, { once: true })
          : http.post(`${AGENT_URL}/send-message`, unavailable, { once: true }),
      );
      const createThread = createHostThread();
      renderSession(undefined, { sessionHost: draftHost, threadSource: { createThread } });

      const composer = await draftComposer();
      await user.type(composer, '/think high{Enter}');
      await user.type(composer, 'Start the notes{Enter}');
      expect(await screen.findByText(/storage unavailable/)).toBeTruthy();
      await user.type(composer, 'Start the notes{Enter}');

      await waitFor(() => expect(sentMessages(thread)).toHaveLength(1));
      expect(createThread).toHaveBeenCalledOnce();
      expect(sentMessages(thread)[0]?.body).toMatchObject({
        resourceId: hostThread.resourceId,
        threadId: hostThread.id,
      });
      expect(patches).toMatchObject([{ metadata: { sessionModel: { thinkingLevel: 'high' } } }]);
    });

    it('runs the first message on the default thinking level once the pick before it is reset, over the level the host saved', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      const { patches } = serveStoredThread({
        ...hostThread,
        metadata: {
          ...hostThread.metadata,
          sessionModel: { modelId: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high' },
        },
      });
      renderSession(undefined, { sessionHost: draftHost, threadSource: { createThread: createHostThread() } });

      const composer = await draftComposer();
      await user.type(composer, '/think low{Enter}');
      await user.type(composer, '/think default{Enter}');
      await user.type(composer, 'Start the notes{Enter}');

      await waitFor(() => expect(sentMessages(thread)).toHaveLength(1));
      const sent = JSON.stringify(sentMessages(thread)[0]?.body);
      expect(sent).toContain('"model":"anthropic/claude-sonnet-4-5"');
      expect(sent).not.toContain('"providerOptions":{"anthropic"');
      expect(patches).toEqual([
        {
          resourceId: hostThread.resourceId,
          metadata: { owner: 'user-1', sessionModel: { modelId: 'anthropic/claude-sonnet-4-5' } },
        },
      ]);
    });

    it('keeps a thinking level picked while the first message is on its way, on the thread that message opened', async () => {
      const user = userEvent.setup();
      serveThread([]);
      const { patches } = serveStoredThread(hostThread);
      let release = () => {};
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let sending = false;
      server.use(
        http.post(
          `${AGENT_URL}/send-message`,
          async () => {
            sending = true;
            await released;
            return HttpResponse.json({ runId: 'run-1', signal: { id: 'signal-1' } });
          },
          { once: true },
        ),
      );
      renderSession(undefined, { sessionHost: draftHost, threadSource: { createThread: createHostThread() } });

      const composer = await draftComposer();
      await user.type(composer, '/think high{Enter}');
      await user.type(composer, 'Start the notes{Enter}');
      await waitFor(() => expect(sending).toBe(true));
      await user.type(composer, '/think low{Enter}');
      release();

      await waitFor(() => expect(patches).toHaveLength(2));
      expect(patches[1]?.metadata).toEqual({ owner: 'user-1', sessionModel: { thinkingLevel: 'low' } });
    });

    it('stores a thinking level picked while the first message stores its picks after them, not under them', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      let store = () => {};
      const { patches } = serveStoredThread(hostThread, {
        saved: new Promise<void>(resolve => {
          store = resolve;
        }),
      });
      renderSession(undefined, { sessionHost: draftHost, threadSource: { createThread: createHostThread() } });

      const composer = await draftComposer();
      await user.type(composer, '/model anthropic/claude-sonnet-4-5{Enter}');
      await user.type(composer, '/think high{Enter}');
      await user.type(composer, 'Start the notes{Enter}');
      await waitFor(() => expect(patches).toHaveLength(1));
      await user.type(composer, '/think low{Enter}');
      store();

      await waitFor(() => expect(sentMessages(thread)).toHaveLength(1));
      await waitFor(() => expect(patches).toHaveLength(2));
      expect(patches.map(patch => patch.metadata?.sessionModel)).toEqual([
        { modelId: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high' },
        { modelId: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'low' },
      ]);
    });

    it('starts the next draft on the default model and thinking level, not the ones picked on the last', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      serveStoredThread(hostThread);
      const nextThread: StoredThread = { ...hostThread, id: 'factory-thread-2' };
      const { patches } = serveStoredThread(nextThread);
      const createThread = vi
        .fn<() => Promise<{ id: string; resourceId: string }>>()
        .mockResolvedValueOnce({ id: hostThread.id, resourceId: hostThread.resourceId })
        .mockResolvedValueOnce({ id: nextThread.id, resourceId: nextThread.resourceId });
      const draft = { sessionHost: draftHost, threadSource: { createThread } };
      const { rerender } = renderSession(undefined, draft);

      await user.type(await draftComposer(), '/model anthropic/claude-sonnet-4-5{Enter}');
      await user.type(await draftComposer(), '/think high{Enter}');
      await user.type(await draftComposer(), 'Start the notes{Enter}');
      await waitFor(() => expect(sentMessages(thread)).toHaveLength(1));
      // The route opens the thread the draft created, then the user starts another draft.
      rerender(
        sessionTree(undefined, {
          sessionHost: { ...host, threadId: hostThread.id },
          threadSource: { threadId: hostThread.id, resourceId: hostThread.resourceId },
        }),
      );
      rerender(sessionTree(undefined, draft));
      await user.type(await draftComposer(), 'Start the plan{Enter}');

      await waitFor(() => expect(sentMessages(thread)).toHaveLength(2));
      expect(sentMessages(thread)[1]?.body).toMatchObject({ threadId: nextThread.id });
      const sent = JSON.stringify(sentMessages(thread)[1]?.body);
      expect(sent).not.toContain('claude-sonnet-4-5');
      expect(sent).not.toContain('"providerOptions":{"anthropic"');
      expect(patches).toEqual([]);
    });
    it("stops the first message's run on the thread the host created", async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      serveStoredThread(hostThread);
      const aborts: unknown[] = [];
      server.use(
        http.post(`${AGENT_URL}/threads/abort`, async ({ request }) => {
          aborts.push(await request.json());
          return HttpResponse.json({ aborted: true });
        }),
      );
      function Stop() {
        const actions = useChatSessionActions();
        return (
          <button type="button" onClick={() => void actions.abort()}>
            Stop run
          </button>
        );
      }
      renderSession(
        <>
          <SessionView emptyState={<p>No messages yet</p>} />
          <Stop />
        </>,
        { sessionHost: draftHost, threadSource: { createThread: createHostThread() } },
      );

      await user.type(await draftComposer(), 'Start the notes{Enter}');
      await waitFor(() => expect(sentMessages(thread)).toHaveLength(1));
      await user.click(screen.getByRole('button', { name: 'Stop run' }));

      await waitFor(() => expect(aborts).toHaveLength(1));
      expect(aborts[0]).toMatchObject({
        threadId: hostThread.id,
        resourceId: hostThread.resourceId,
        expectedRunId: 'run-1',
      });
    });

    it("opens a thread of its own for a new draft after the last draft's first message failed", async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      serveStoredThread(hostThread);
      const nextThread: StoredThread = { ...hostThread, id: 'factory-thread-2' };
      serveStoredThread(nextThread);
      server.use(
        http.post(`${AGENT_URL}/send-message`, () => HttpResponse.json({ error: 'unavailable' }, { status: 503 }), {
          once: true,
        }),
      );
      const createThread = vi
        .fn<() => Promise<{ id: string; resourceId: string }>>()
        .mockResolvedValueOnce({ id: hostThread.id, resourceId: hostThread.resourceId })
        .mockResolvedValueOnce({ id: nextThread.id, resourceId: nextThread.resourceId });
      const draft = { sessionHost: draftHost, threadSource: { createThread } };
      const { rerender } = renderSession(undefined, draft);

      await user.type(await draftComposer(), 'Start the notes{Enter}');
      await waitFor(() => expect(createThread).toHaveBeenCalledOnce());
      // The person leaves the failed draft for another thread, then starts a new draft.
      rerender(sessionTree(undefined, { sessionHost: host }));
      rerender(sessionTree(undefined, draft));
      await user.type(await draftComposer(), 'Start the plan{Enter}');

      await waitFor(() => expect(sentMessages(thread)).toHaveLength(1));
      expect(createThread).toHaveBeenCalledTimes(2);
      expect(sentMessages(thread)[0]?.body).toMatchObject({ threadId: nextThread.id });
    });
  });

  it('keeps a model and a thinking level picked one after the other while the first is still saving', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    let release!: () => void;
    const { patches } = serveStoredThread(notesThread, { saved: new Promise<void>(resolve => (release = resolve)) });
    renderSession();
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, '/model anthropic/claude-sonnet-4-5{Enter}');
    await user.type(composer, '/think high{Enter}');
    await waitFor(() => expect(patches.length).toBeGreaterThan(0));
    release();

    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]?.metadata).toMatchObject({
      sessionModel: { modelId: 'anthropic/claude-sonnet-4-5', thinkingLevel: 'high' },
    });
  });

  it('stops loading and shows the failure when the thread history cannot be read', async () => {
    serveThread([]);
    server.use(
      http.post(`${AGENT_URL}/threads/subscribe`, () =>
        HttpResponse.json({ error: 'storage unavailable' }, { status: 500 }),
      ),
    );
    renderSession();

    expect(await screen.findByText(/Failed to load messages/)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Conversation' }).getAttribute('aria-busy')).toBe('false');
  });

  it('lists the agent threads for the resource', async () => {
    function ThreadTitles() {
      const { threads } = useChatSessionActions();
      return <p>{threads?.list?.map(thread => thread.title).join(',')}</p>;
    }
    const thread = serveThread([]);
    renderSession(<ThreadTitles />);
    await thread.ready();

    expect(await screen.findByText('Notes')).toBeTruthy();
  });
  it('clones the thread and opens the copy', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    let cloneBody: unknown;
    server.use(
      http.post(`${TEST_BASE_URL}/api/memory/threads/${THREAD}/clone`, async ({ request }) => {
        cloneBody = await request.json();
        return HttpResponse.json({ thread: { id: 'thread-copy', resourceId: RESOURCE }, clonedMessages: [] });
      }),
    );
    renderSession();
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, '/clone{Enter}');

    await waitFor(() => expect(host.navigate).toHaveBeenCalledWith('/sessions/thread-copy'));
    expect(cloneBody).toMatchObject({ resourceId: RESOURCE });
  });

  it('sets a goal, shows its evaluation, and clears it', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    let goal: Record<string, unknown> | undefined;
    const objectiveUrl = `${AGENT_URL}/threads/${THREAD}/objective`;
    server.use(
      http.get(objectiveUrl, () => HttpResponse.json({ goal })),
      http.put(objectiveUrl, async ({ request }) => {
        const { objective } = (await request.json()) as { objective: string };
        goal = { id: 'g1', objective, status: 'active', runsUsed: 0, maxRuns: 5, startedAt: 1, updatedAt: 1 };
        return HttpResponse.json({ goal });
      }),
      http.delete(objectiveUrl, () => {
        goal = undefined;
        return HttpResponse.json({});
      }),
    );
    renderSession();
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, '/goal Ship the release notes{Enter}');
    expect(await screen.findByText('Ship the release notes')).toBeTruthy();
    expect(screen.getByText('0/5')).toBeTruthy();

    await user.type(composer, 'Go{Enter}');
    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
    await thread.emit({ type: 'start', runId: 'run-1', from: 'AGENT', payload: {} });
    // Judge progress: updates the panel, adds no transcript row.
    for (let i = 0; i < 3; i++) {
      await thread.emit({
        type: 'goal',
        runId: 'run-1',
        from: 'AGENT',
        payload: {
          objective: 'Ship the release notes',
          iteration: 1,
          maxRuns: 5,
          passed: false,
          status: 'active',
          results: [],
          pending: true,
        },
      });
    }
    await thread.emit({
      type: 'goal',
      runId: 'run-1',
      from: 'AGENT',
      payload: {
        objective: 'Ship the release notes',
        iteration: 1,
        maxRuns: 5,
        passed: false,
        status: 'active',
        results: [],
        reason: 'Notes file missing',
      },
    });
    expect(await screen.findByText('Goal not met yet (1/5): Notes file missing')).toBeTruthy();
    expect(screen.queryAllByText(/^Goal not met yet/)).toHaveLength(1);
    expect(screen.getByText('1/5')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /clear/i }));
    await waitFor(() => expect(screen.queryByText('1/5')).toBeNull());
  });

  describe('the browser time zone', () => {
    const stubBrowserTimeZone = (timeZone: string) => {
      const real = Intl.DateTimeFormat.prototype.resolvedOptions;
      vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(
        function (this: Intl.DateTimeFormat) {
          return { ...real.call(this), timeZone };
        },
      );
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('sends the browser time zone as a message attribute', async () => {
      stubBrowserTimeZone('Asia/Tokyo');
      const user = userEvent.setup();
      const thread = serveThread([]);
      renderSession();
      await thread.ready();

      const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
        'textbox',
      );
      await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
      await user.type(composer, 'When should we meet?{Enter}');

      await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
      expect(thread.requests.find(request => request.path === 'send-message')?.body).toMatchObject({
        message: { attributes: { timeZone: 'Asia/Tokyo' } },
      });
    });

    it('queues a follow-up with the browser time zone as a message attribute', async () => {
      stubBrowserTimeZone('Asia/Tokyo');
      let queued: unknown;
      server.use(
        http.post(`${AGENT_URL}/queue-message`, async ({ request }) => {
          queued = await request.json();
          return HttpResponse.json({ accepted: true, signal: { id: 'signal-2' } });
        }),
      );
      function FollowUp() {
        const { followUp } = useChatSessionActions();
        return <button onClick={() => void followUp?.('And after lunch?')}>Queue</button>;
      }
      const thread = serveThread([]);
      renderSession(<FollowUp />);
      await thread.ready();

      await userEvent.setup().click(screen.getByRole('button', { name: 'Queue' }));

      await waitFor(() => expect(queued).toBeDefined());
      expect(queued).toMatchObject({
        message: { contents: 'And after lunch?', attributes: { timeZone: 'Asia/Tokyo' } },
        resourceId: RESOURCE,
        threadId: THREAD,
      });
    });
  });
});
