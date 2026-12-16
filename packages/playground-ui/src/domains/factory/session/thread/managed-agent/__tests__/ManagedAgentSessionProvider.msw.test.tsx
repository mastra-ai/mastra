// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type { CreateMemoryThreadResponse, SerializedRouteResponse } from '@mastra/client-js';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { factoryWebKeys, usePersonalModelDefaults } from '@mastra/react/hooks/factory';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { forwardRef, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionView } from '../../chat/components/SessionView';
import { SessionHostContext, useSessionHost } from '../../chat/context/SessionHostContext';
import type { SessionHost, SessionHostData, SessionLinkProps } from '../../chat/context/SessionHostContext';
import { useChatSessionActions } from '../../chat/context/useChatSessionActions';
import { useChatTranscript } from '../../chat/context/useChatTranscript';
import { useDraftSessionStart } from '../../chat/hooks/useDraftSessionStart';
import type { DraftSessionStartOptions } from '../../chat/hooks/useDraftSessionStart';
import { OverlaysProvider } from '../../chat/overlays';
import { ManagedAgentSessionProvider } from '../ManagedAgentSessionProvider';
import type { CodeModeResult, CodeModeSuspension, CodeModeToolCall } from '@/domains/chat/tools/code-mode';
import { SidebarProvider } from '@/ds/components/Sidebar';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL, waitForMutationsIdle } from '@/test/render';

// jsdom has no layout, so it ships no scrollIntoView; the slash-command menu calls it.
Element.prototype.scrollIntoView = () => {};

const AGENT = 'coder';
const RESOURCE = 'user-1';
const THREAD = 'thread-1';
const AGENT_URL = `${TEST_BASE_URL}/api/agents/${AGENT}`;

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds));

const notesThread: SerializedRouteResponse<'GET /memory/threads/:threadId'> = {
  id: THREAD,
  title: 'Notes',
  resourceId: RESOURCE,
  createdAt: at(0).toISOString(),
  updatedAt: at(0).toISOString(),
};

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

const data: SessionHostData = {
  viewer: { authEnabled: false },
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
    http.get(`${TEST_BASE_URL}/web/config/default-model`, () =>
      HttpResponse.json({ modelId: null, thinkingLevel: null, modelPacks: [], defaultModelPackId: null }),
    ),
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
    http.get(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, () => HttpResponse.json(notesThread)),
  );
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

/** Reads the person's model defaults the way a host does and hands them to the session. */
function HostedSession(props: Omit<ComponentProps<typeof ManagedAgentSessionProvider>, 'personalDefaults'>) {
  return <ManagedAgentSessionProvider {...props} personalDefaults={usePersonalModelDefaults()} />;
}

function sessionView(
  children: ReactNode = <SessionView emptyState={<p>No messages yet</p>} />,
  onActivityChange?: (threadId: string, status: string | undefined) => void,
  beforeFirstSend?: () => Promise<void>,
  sessionHost: SessionHost = host,
) {
  return (
    <SessionHostContext.Provider value={sessionHost}>
      <SidebarProvider>
        <OverlaysProvider>
          <HostedSession
            agentId={AGENT}
            resourceId={RESOURCE}
            threadId={sessionHost.threadId}
            baseUrl={TEST_BASE_URL}
            onActivityChange={onActivityChange}
            beforeFirstSend={beforeFirstSend}
          >
            {children}
          </HostedSession>
        </OverlaysProvider>
      </SidebarProvider>
    </SessionHostContext.Provider>
  );
}

function renderSession(...args: Parameters<typeof sessionView>) {
  return renderWithProviders(sessionView(...args));
}

function visit(userId: string) {
  const viewer = { authEnabled: true, user: { userId } };
  return sessionView(undefined, undefined, undefined, { ...host, data: { ...data, viewer } });
}

describe('ManagedAgentSessionProvider', () => {
  it('lets you read a reopened thread once access is confirmed, but waits for live history to send or approve', async () => {
    const user = userEvent.setup();
    const first = serveThread([question, awaitingApproval]);
    const { queryClient, rerender } = renderWithProviders(visit('alice'));
    await first.ready();
    await screen.findByRole('button', { name: /approve/i });
    rerender(<></>);
    queryClient.setDefaultOptions({ queries: { staleTime: Infinity, retry: false } });

    const reopened = serveThread([question]);
    const access = Promise.withResolvers<void>();
    server.use(
      http.get(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, async () => {
        await access.promise;
        return HttpResponse.json(notesThread);
      }),
    );
    rerender(visit('alice'));
    expect(screen.queryByText('Write the notes file')).toBeNull();
    access.resolve();
    await screen.findByText('Write the notes file');
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    const composer = within(screen.getByRole('region', { name: 'Thread composer' })).getByRole('textbox');
    await user.type(composer, 'Hello{Enter}');
    expect(reopened.requests).toEqual([]);

    await reopened.ready();
    expect(screen.getAllByText('Write the notes file')).toHaveLength(1);
    await user.type(composer, '{Enter}');
    await waitFor(() => expect(reopened.requests.map(request => request.path)).toEqual(['send-message']));
  });

  it('clears the previous messages when the viewer changes', async () => {
    const alice = serveThread([question]);
    const { queryClient, rerender } = renderWithProviders(visit('alice'));
    await alice.ready();
    await screen.findByText('Write the notes file');

    const bob = serveThread([]);
    rerender(visit('bob'));
    await waitForMutationsIdle(queryClient);
    expect(screen.queryByText('Write the notes file')).toBeNull();
    await bob.ready();
    await screen.findByText('No messages yet');
  });

  it('replaces the preview with the error when the live history request fails', async () => {
    const first = serveThread([question]);
    const { rerender } = renderWithProviders(visit('alice'));
    await first.ready();
    await screen.findByText('Write the notes file');
    rerender(<></>);

    const failure = Promise.withResolvers<void>();
    server.use(
      http.post(`${AGENT_URL}/threads/subscribe`, async () => {
        await failure.promise;
        return HttpResponse.json({ error: 'unavailable' }, { status: 500 });
      }),
    );
    rerender(visit('alice'));
    await screen.findByText('Write the notes file');
    failure.resolve();
    await screen.findByText(/Failed to load messages/);
    expect(screen.queryByText('Write the notes file')).toBeNull();
  });

  it('discards the preview when the thread becomes private', async () => {
    const first = serveThread([question]);
    const { queryClient, rerender } = renderWithProviders(visit('alice'));
    await first.ready();
    await screen.findByText('Write the notes file');
    rerender(<></>);

    server.use(
      http.get(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, () => new HttpResponse(null, { status: 404 })),
    );
    rerender(visit('alice'));
    await waitForMutationsIdle(queryClient);
    expect(screen.queryByText('Write the notes file')).toBeNull();
    rerender(<></>);

    const restored = serveThread([]);
    rerender(visit('alice'));
    await waitForMutationsIdle(queryClient);
    expect(screen.queryByText('Write the notes file')).toBeNull();
    await restored.ready();
    await screen.findByText('No messages yet');
  });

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
    renderSession(undefined, activity);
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
    renderSession(undefined, undefined, async () => {
      sentBefore.push(thread.requests.length);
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
    renderSession(undefined, undefined, hook);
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
    renderSession(undefined, undefined, hook);
    await screen.findByText(/Failed to load messages/);

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    const subscribesBeforeSend = subscribes;
    await user.type(composer, 'More{Enter}');

    // The send subscribes again; the hook would have run before it.
    await waitFor(() => expect(subscribes).toBeGreaterThan(subscribesBeforeSend));
    expect(hook).not.toHaveBeenCalled();
  });

  const sentClientMessageId = (requests: Array<{ path: string; body: unknown }>) =>
    JSON.stringify(requests.find(request => request.path === 'send-message')?.body).match(
      /"clientMessageId":"([^"]+)"/,
    )?.[1];

  const echo = (text: string, clientMessageId: string | undefined) => ({
    type: 'data-user-message',
    runId: 'run-1',
    from: 'AGENT',
    data: { id: 'signal-1', type: 'user-message', contents: text, metadata: { clientMessageId } },
  });

  it('keeps a sent message as one bubble when the server echoes it', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    renderSession();
    await thread.ready();

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
    await user.type(composer, 'Hello there{Enter}');
    const bubble = await screen.findByText('Hello there');
    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));

    await thread.emit(echo('Hello there', sentClientMessageId(thread.requests)));

    expect(screen.getByText('Hello there')).toBe(bubble);
  });

  describe('on a draft whose thread id the host mints up front', () => {
    /** Shows a card's prompt while its thread is created, then sends it, as a host's card start does. */
    function CardStart({ prompt }: { prompt: string }) {
      const { localUser } = useChatTranscript();
      const { send } = useChatSessionActions();
      const [shownMessageId, setShownMessageId] = useState<string>();
      return (
        <>
          <button type="button" onClick={() => setShownMessageId(localUser(prompt))}>
            Show prompt
          </button>
          <button type="button" onClick={() => void send({ text: prompt, shownMessageId })}>
            Send prompt
          </button>
        </>
      );
    }

    const draft = (newThread: boolean, resourceId = RESOURCE) => (
      <SessionHostContext.Provider value={host}>
        <SidebarProvider>
          <OverlaysProvider>
            <HostedSession
              agentId={AGENT}
              resourceId={resourceId}
              threadId={THREAD}
              newThread={newThread}
              baseUrl={TEST_BASE_URL}
            >
              <SessionView emptyState={<p>No messages yet</p>} />
              <CardStart prompt="Plan the launch" />
            </HostedSession>
          </OverlaysProvider>
        </SidebarProvider>
      </SessionHostContext.Provider>
    );

    it('shows the prompt at once and keeps it one bubble while its thread opens, sends and echoes', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      // The draft starts on the viewer's resource, then opens on the Factory's shared resource.
      const view = renderWithProviders(draft(true, 'draft-owner'));

      await user.click(await screen.findByRole('button', { name: 'Show prompt' }));
      const bubble = await screen.findByText('Plan the launch');

      view.rerender(draft(false));
      expect(screen.getByRole('region', { name: 'Conversation' }).getAttribute('aria-busy')).toBe('false');
      expect(screen.getByText('Plan the launch')).toBe(bubble);

      await user.click(screen.getByRole('button', { name: 'Send prompt' }));
      await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
      expect(screen.getByText('Plan the launch')).toBe(bubble);

      await thread.emit(echo('Plan the launch', sentClientMessageId(thread.requests)));
      expect(screen.getByText('Plan the launch')).toBe(bubble);
    });

    it('reads nothing for the thread and does not subscribe to it until it exists', async () => {
      const thread = serveThread([]);
      const reads: string[] = [];
      server.use(
        http.get(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, () => {
          reads.push('thread');
          return HttpResponse.json({ id: THREAD, title: 'Notes', resourceId: RESOURCE });
        }),
        http.post(`${AGENT_URL}/threads/subscribe`, () => {
          reads.push('subscribe');
          return new HttpResponse(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
        }),
      );
      const view = renderWithProviders(draft(true));
      await screen.findByText('No messages yet');
      expect(reads).toEqual([]);
      expect(thread.requests).toEqual([]);

      view.rerender(draft(false));
      await waitFor(() => expect(reads.toSorted()).toEqual(['subscribe', 'thread']));
    });

    it('keeps the prompt one bubble when the server takes it on the legacy route', async () => {
      const user = userEvent.setup();
      serveThread([]);
      let streamed = false;
      server.use(
        http.post(`${AGENT_URL}/send-message`, () => new HttpResponse(null, { status: 404 })),
        http.post(`${AGENT_URL}/signals`, () => new HttpResponse(null, { status: 404 })),
        http.post(`${AGENT_URL}/stream`, () => {
          streamed = true;
          return new HttpResponse(new ReadableStream({ start: controller => controller.close() }), {
            headers: { 'content-type': 'text/event-stream' },
          });
        }),
      );
      renderWithProviders(draft(false));

      await user.click(await screen.findByRole('button', { name: 'Show prompt' }));
      const bubble = await screen.findByText('Plan the launch');
      await user.click(screen.getByRole('button', { name: 'Send prompt' }));
      await waitFor(() => expect(streamed).toBe(true));

      expect(screen.getByText('Plan the launch')).toBe(bubble);
    });
  });

  describe('on a draft its first prompt starts', () => {
    type CreateSession = DraftSessionStartOptions['createSession'];

    afterEach(() => {
      sessionStorage.clear();
    });

    /** A host's draft page with one session mount from the draft to its thread, which the start opens by replacing the URL. */
    function DraftRoute({ createSession, onNavigate }: { createSession: CreateSession; onNavigate?: () => void }) {
      const [route, setRoute] = useState<{ pathname: string; state: unknown }>({
        pathname: '/sessions/new',
        state: null,
      });
      const onThread = route.pathname === `/sessions/${THREAD}`;
      const routeHost: SessionHost = {
        ...host,
        threadId: onThread ? THREAD : undefined,
        draftSessionId: onThread ? undefined : THREAD,
        routeKind: onThread ? 'user-thread' : 'user-draft',
        location: { pathname: route.pathname, search: '', state: route.state },
        navigate: (to, options) => {
          onNavigate?.();
          setRoute({ pathname: typeof to === 'string' ? to : to.pathname, state: options?.state ?? null });
        },
      };
      return (
        <SessionHostContext.Provider value={routeHost}>
          <SidebarProvider>
            <OverlaysProvider>
              <HostedSession
                agentId={AGENT}
                resourceId={RESOURCE}
                threadId={THREAD}
                newThread={!onThread}
                baseUrl={TEST_BASE_URL}
              >
                <output aria-label="Location">{route.pathname}</output>
                <DraftStartView createSession={createSession} />
              </HostedSession>
            </OverlaysProvider>
          </SidebarProvider>
        </SessionHostContext.Provider>
      );
    }

    function DraftStartView({ createSession }: { createSession: CreateSession }) {
      const start = useDraftSessionStart({ ready: true, createSession });
      const onDraft = useSessionHost().routeKind === 'user-draft';
      return <SessionView start={onDraft ? start : undefined} emptyState={<p>No messages yet</p>} />;
    }

    const location = () => screen.getByLabelText('Location').textContent;
    const composer = async () =>
      within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');

    it('shows the first prompt on the draft while its session is created, then opens the thread and sends it once', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      const created = Promise.withResolvers<{ sessionId: string; threadId: string }>();
      const createSession = vi.fn<CreateSession>(() => created.promise);
      renderWithProviders(<DraftRoute createSession={createSession} />);

      await user.type(await composer(), 'Plan the launch{Enter}');
      const bubble = await screen.findByText('Plan the launch');
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({ draftId: THREAD, prompt: 'Plan the launch' }),
      );
      expect(location()).toBe('/sessions/new');

      created.resolve({ sessionId: THREAD, threadId: THREAD });
      await waitFor(() => expect(location()).toBe(`/sessions/${THREAD}`));
      await thread.ready();
      await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
      expect(thread.requests.filter(request => request.path === 'send-message')).toHaveLength(1);
      expect(screen.getByText('Plan the launch')).toBe(bubble);
    });

    it('keeps the draft and gives the prompt back when its session cannot be created, then retries on the same draft id', async () => {
      const user = userEvent.setup();
      serveThread([]);
      const createSession = vi
        .fn<CreateSession>()
        .mockRejectedValueOnce(new Error('The server is busy'))
        .mockResolvedValueOnce({ sessionId: THREAD, threadId: THREAD });
      renderWithProviders(<DraftRoute createSession={createSession} />);

      await user.type(await composer(), 'Plan the launch{Enter}');

      expect(await screen.findByText(/Could not create the session: The server is busy/)).toBeTruthy();
      expect(location()).toBe('/sessions/new');
      expect(screen.getByDisplayValue('Plan the launch')).toBe(await composer());
      expect(screen.queryByText('Plan the launch', { ignore: 'script, style, textarea' })).toBeNull();

      await user.click(await composer());
      await user.keyboard('{Enter}');
      await waitFor(() => expect(location()).toBe(`/sessions/${THREAD}`));
      expect(createSession.mock.calls.map(([draft]) => draft.draftId)).toEqual([THREAD, THREAD]);
    });

    it('takes back a failed start’s notice once the next start succeeds, so the run it sends is not read as failed', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      const createSession = vi
        .fn<CreateSession>()
        .mockRejectedValueOnce(new Error('The server is busy'))
        .mockResolvedValueOnce({ sessionId: THREAD, threadId: THREAD });
      renderWithProviders(<DraftRoute createSession={createSession} />);
      await user.type(await composer(), 'Plan the launch{Enter}');
      await screen.findByText(/Could not create the session/);

      await user.click(await composer());
      await user.keyboard('{Enter}');
      await waitFor(() => expect(location()).toBe(`/sessions/${THREAD}`));
      await thread.ready();
      await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));

      expect(screen.queryByText(/Could not create the session/)).toBeNull();
      expect(screen.queryByText('Something went wrong')).toBeNull();
    });

    it('shows why a host’s own start failed and gives the prompt back', async () => {
      const user = userEvent.setup();
      serveThread([]);
      const draftHost: SessionHost = { ...host, threadId: undefined, draftSessionId: THREAD, routeKind: 'user-draft' };
      const start = { ready: true, start: () => Promise.reject(new Error('The repository was unlinked')) };
      renderWithProviders(
        <SessionHostContext.Provider value={draftHost}>
          <SidebarProvider>
            <OverlaysProvider>
              <HostedSession agentId={AGENT} resourceId={RESOURCE} threadId={THREAD} newThread baseUrl={TEST_BASE_URL}>
                <SessionView start={start} emptyState={<p>No messages yet</p>} />
              </HostedSession>
            </OverlaysProvider>
          </SidebarProvider>
        </SessionHostContext.Provider>,
      );

      await user.type(await composer(), 'Plan the launch{Enter}');

      expect(await screen.findByText('The repository was unlinked')).toBeTruthy();
      expect(screen.getByDisplayValue('Plan the launch')).toBe(await composer());
    });

    it('leaves someone who left the draft where they went, and sends the prompt once they open its session', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      const created = Promise.withResolvers<{ sessionId: string; threadId: string }>();
      const navigated = vi.fn();
      const view = renderWithProviders(<DraftRoute createSession={() => created.promise} onNavigate={navigated} />);
      await user.type(await composer(), 'Plan the launch{Enter}');
      await screen.findByText('Plan the launch');

      view.rerender(<p>Elsewhere</p>);
      await act(async () => created.resolve({ sessionId: THREAD, threadId: THREAD }));
      expect(navigated).not.toHaveBeenCalled();

      view.rerender(
        <SessionHostContext.Provider value={host}>
          <SidebarProvider>
            <OverlaysProvider>
              <HostedSession agentId={AGENT} resourceId={RESOURCE} threadId={THREAD} baseUrl={TEST_BASE_URL}>
                <SessionView emptyState={<p>No messages yet</p>} />
              </HostedSession>
            </OverlaysProvider>
          </SidebarProvider>
        </SessionHostContext.Provider>,
      );
      await thread.ready();

      await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
      expect(thread.requests.filter(request => request.path === 'send-message')).toHaveLength(1);
      expect(JSON.stringify(thread.requests.find(request => request.path === 'send-message')?.body)).toContain(
        'Plan the launch',
      );
      expect(await composer()).toHaveProperty('value', '');
      expect(screen.queryByText(/The previous message may not have been sent/)).toBeNull();
    });
  });

  it('stores the thinking level on the thread and sends the thread model with it', async () => {
    const user = userEvent.setup();
    const thread = serveThread([]);
    let metadata: Record<string, unknown> = { sessionModel: { modelId: 'anthropic/claude-sonnet-4-5' } };
    const patches: unknown[] = [];
    server.use(
      http.get(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, () =>
        HttpResponse.json({ id: THREAD, title: 'Notes', resourceId: RESOURCE, metadata }),
      ),
      http.patch(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, async ({ request }) => {
        const body = (await request.json()) as { metadata: Record<string, unknown> };
        patches.push(body);
        metadata = body.metadata;
        return HttpResponse.json({ id: THREAD, title: 'Notes', resourceId: RESOURCE, metadata });
      }),
    );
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
    const patches: Array<{ metadata: Record<string, unknown> }> = [];
    server.use(
      // The open thread is not on the first page of the list.
      http.get(`${TEST_BASE_URL}/api/memory/threads`, () =>
        HttpResponse.json({ threads: [], total: 150, page: 0, perPage: 100, hasMore: true }),
      ),
      http.get(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, () =>
        HttpResponse.json({
          id: THREAD,
          title: 'Notes',
          resourceId: RESOURCE,
          metadata: { boardCardId: 'card-7', sessionModel: { modelId: 'anthropic/claude-sonnet-4-5' } },
        }),
      ),
      http.patch(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, async ({ request }) => {
        const body = (await request.json()) as { metadata: Record<string, unknown> };
        patches.push(body);
        return HttpResponse.json({ id: THREAD, title: 'Notes', resourceId: RESOURCE, metadata: body.metadata });
      }),
    );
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
    server.use(
      http.get(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, async () => {
        await threadLoaded;
        return HttpResponse.json({
          id: THREAD,
          title: 'Notes',
          resourceId: RESOURCE,
          metadata: { sessionModel: { modelId: 'anthropic/claude-sonnet-4-5' } },
        });
      }),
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
    const patches: Array<{ metadata: Record<string, unknown> }> = [];
    server.use(
      http.get(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, async () => {
        await threadLoaded;
        return HttpResponse.json({
          id: THREAD,
          title: 'Notes',
          resourceId: RESOURCE,
          metadata: { sessionModel: { modelId: 'anthropic/claude-sonnet-4-5' } },
        });
      }),
      http.patch(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, async ({ request }) => {
        const body = (await request.json()) as { metadata: Record<string, unknown> };
        patches.push(body);
        return HttpResponse.json({ id: THREAD, title: 'Notes', resourceId: RESOURCE, metadata: body.metadata });
      }),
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
    const created: CreateMemoryThreadResponse = {
      id: 'thread-new',
      resourceId: RESOURCE,
      createdAt: at(0),
      updatedAt: at(0),
    };
    server.use(http.post(`${TEST_BASE_URL}/api/memory/threads`, () => HttpResponse.json(created)));
    const draftHost: SessionHost = {
      ...host,
      threadId: undefined,
      routeKind: 'draft',
      location: { pathname: '/sessions/new', search: '', state: null },
    };
    renderSession(undefined, undefined, undefined, draftHost);

    const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole('textbox');
    await user.type(composer, 'Start the notes{Enter}');

    await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
    expect(thread.requests.map(request => request.path)).not.toContain('stream');
    expect(thread.requests.find(request => request.path === 'send-message')?.body).toMatchObject({
      resourceId: RESOURCE,
      threadId: 'thread-new',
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

    it.each([
      { order: 'the server shows it before the queue answers, and its run starts', answerFirst: false, end: 'starts' },
      { order: 'the queue answers before the server shows it, and its run starts', answerFirst: true, end: 'starts' },
      { order: 'the queue answers, then the server cancels it', answerFirst: true, end: 'cancelled' },
      { order: 'the thread is idle, so its run starts with no queued copy', answerFirst: true, end: 'idle' },
    ])('keeps a queued follow-up one bubble from the moment it shows, when $order', async ({ answerFirst, end }) => {
      const answer = Promise.withResolvers<void>();
      let queued: unknown;
      server.use(
        http.post(`${AGENT_URL}/queue-message`, async ({ request }) => {
          queued = await request.json();
          await answer.promise;
          return HttpResponse.json({ accepted: true, signal: { id: 'signal-2' } });
        }),
      );
      const queuedFollowUp = Promise.withResolvers<void>();
      function FollowUp() {
        const { localUser } = useChatTranscript();
        const { followUp } = useChatSessionActions();
        const queue = () =>
          void followUp?.('And after lunch?', { shownMessageId: localUser('And after lunch?') })?.then(() =>
            queuedFollowUp.resolve(),
          );
        return <button onClick={queue}>Queue</button>;
      }
      const thread = serveThread([]);
      renderSession(
        <>
          <SessionView emptyState={<p>No messages yet</p>} />
          <FollowUp />
        </>,
      );
      await thread.ready();

      await userEvent.setup().click(screen.getByRole('button', { name: 'Queue' }));
      const bubble = await screen.findByText('And after lunch?');
      await waitFor(() => expect(queued).toBeDefined());
      const clientMessageId = JSON.stringify(queued).match(/"clientMessageId":"([^"]+)"/)?.[1];
      expect(clientMessageId).toBeDefined();
      const answerQueue = async () => {
        await act(async () => {
          answer.resolve();
          await queuedFollowUp.promise;
        });
        expect(screen.getByText('And after lunch?')).toBe(bubble);
      };

      if (answerFirst) await answerQueue();
      if (end === 'idle') {
        // An idle thread starts the run at once: the server's only copy is the delivered one, keyed as the prompt.
        await thread.emit({
          type: 'data-user-message',
          runId: 'run-2',
          from: 'AGENT',
          data: { id: 'signal-2', type: 'user', contents: 'And after lunch?', metadata: { clientMessageId } },
        });
        expect(screen.getByText('And after lunch?')).toBe(bubble);
        return;
      }
      await thread.emit({
        type: 'data-user-message-pending',
        runId: 'run-1',
        from: 'AGENT',
        data: {
          id: 'signal-2',
          type: 'user',
          contents: 'And after lunch?',
          metadata: { status: 'queued', clientMessageId },
        },
      });
      expect(screen.getByText('And after lunch?')).toBe(bubble);
      if (!answerFirst) await answerQueue();

      if (end === 'cancelled') {
        await thread.emit({
          type: 'data-user-message-cancelled',
          runId: 'run-1',
          from: 'AGENT',
          data: { id: 'signal-2' },
        });
        await waitFor(() => expect(screen.queryByText('And after lunch?')).toBeNull());
        return;
      }
      // Its run starts: the server's delivered copy names only the signal id.
      await thread.emit({
        type: 'data-user-message',
        runId: 'run-2',
        from: 'AGENT',
        data: { id: 'signal-2', type: 'user', contents: 'And after lunch?' },
      });
      expect(screen.getByText('And after lunch?')).toBe(bubble);
    });
  });

  describe('on a host other than standalone Factory', () => {
    afterEach(() => {
      document.title = '';
    });

    it("titles the tab with the host's name and gives the host its title back on leaving", async () => {
      document.title = 'Agents | Mastra Platform';
      const thread = serveThread([]);
      const rendered = renderSession(undefined, undefined, undefined, { ...host, appTitle: 'Mastra Platform' });
      await thread.ready();

      await waitFor(() => expect(document.title).toBe('Notes | Mastra Platform'));
      rendered.unmount();
      expect(document.title).toBe('Agents | Mastra Platform');
    });

    it('keeps the Factory name in the tab title when the host names none', async () => {
      const thread = serveThread([]);
      renderSession();
      await thread.ready();

      await waitFor(() => expect(document.title).toBe('Notes | Mastra Factory'));
    });

    it('leaves the factory out of the session state when the session has none', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      renderSession();
      await thread.ready();

      const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
        'textbox',
      );
      await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
      await user.type(composer, '/settings{Enter}');

      expect(await screen.findByText(/Session: thread-1/)).toBeTruthy();
      expect(screen.queryByText(/Factory:/)).toBeNull();
    });

    it('opens the keyboard shortcuts on ? and closes them on Escape', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      renderSession(undefined, undefined, undefined, { ...host, factoryProjectId: 'project-1' });
      await thread.ready();
      await screen.findByRole('region', { name: 'Thread composer' });

      await user.keyboard('?');
      const dialog = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
      // Only a host that binds global search lists its shortcut.
      expect(within(dialog).queryByText('Search and navigate')).toBeNull();

      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull());
    });

    it('stops the running turn on Escape when no overlay is open', async () => {
      const user = userEvent.setup();
      const thread = serveThread([]);
      let aborted = false;
      server.use(
        http.post(`${AGENT_URL}/threads/abort`, () => {
          aborted = true;
          return HttpResponse.json({ aborted: true });
        }),
      );
      renderSession(undefined, undefined, undefined, { ...host, factoryProjectId: 'project-1' });
      await thread.ready();

      const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
        'textbox',
      );
      await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
      await user.type(composer, 'Go{Enter}');
      await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
      await thread.emit({ type: 'start', runId: 'run-1', from: 'AGENT', payload: {} });

      await user.keyboard('{Escape}');
      await waitFor(() => expect(aborted).toBe(true));
    });

    describe('model and thinking', () => {
      const SONNET = 'anthropic/claude-sonnet-4-5';
      const GPT = 'openai/gpt-5';
      const draftHost: SessionHost = {
        ...host,
        threadId: undefined,
        routeKind: 'draft',
        location: { pathname: '/sessions/new', search: '', state: null },
      };

      function servePersonalDefaults(thinkingLevel: string | null = null, loaded?: Promise<void>) {
        server.use(
          http.get(`${TEST_BASE_URL}/web/config/default-model`, async () => {
            await loaded;
            return HttpResponse.json({
              modelId: null,
              thinkingLevel,
              modelPacks: [
                { id: 'everyday', name: 'Everyday', models: [{ modelId: SONNET, thinkingLevel: 'medium' }] },
                { id: 'deep', name: 'Deep', models: [{ modelId: GPT, thinkingLevel: 'high' }] },
              ],
              defaultModelPackId: 'everyday',
            });
          }),
          http.get(`${TEST_BASE_URL}/web/config/models`, () =>
            HttpResponse.json({
              models: [
                { id: SONNET, provider: 'anthropic', modelName: 'claude-sonnet-4-5', hasApiKey: true },
                { id: GPT, provider: 'openai', modelName: 'gpt-5', hasApiKey: true },
              ],
            }),
          ),
        );
      }

      function serveThreadCreation() {
        const created: unknown[] = [];
        server.use(
          http.post(`${TEST_BASE_URL}/api/memory/threads`, async ({ request }) => {
            created.push(await request.json());
            return HttpResponse.json({ id: 'thread-new', resourceId: RESOURCE, createdAt: at(0), updatedAt: at(0) });
          }),
        );
        return created;
      }

      function serveThreadModel(sessionModel: Record<string, string>, loaded?: Promise<void>) {
        server.use(
          http.get(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, async () => {
            await loaded;
            return HttpResponse.json({ id: THREAD, title: 'Notes', resourceId: RESOURCE, metadata: { sessionModel } });
          }),
        );
      }

      const sentBody = (requests: Array<{ path: string; body: unknown }>) =>
        JSON.stringify(requests.find(request => request.path === 'send-message')?.body);

      it('starts a draft on the personal default pack', async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults();
        serveThreadCreation();
        renderSession(undefined, undefined, undefined, draftHost);

        await user.click(await screen.findByRole('button', { name: 'Session model' }));
        const packs = await screen.findByRole('region', { name: 'Packs' });
        expect(within(packs).getByRole('button', { name: 'Everyday' })).toBeTruthy();
        expect(within(packs).getByRole('button', { name: 'Deep' })).toBeTruthy();
        await user.keyboard('{Escape}');

        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await user.type(composer, 'Start the notes{Enter}');

        await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
        expect(sentBody(thread.requests)).toContain(`"model":"${SONNET}"`);
      });

      it('sends the first message of a draft on the pack picked before it, and keeps the pick on the thread', async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults();
        const created = serveThreadCreation();
        renderSession(undefined, undefined, undefined, draftHost);

        await user.click(await screen.findByRole('button', { name: 'Session model' }));
        await user.click(
          within(await screen.findByRole('region', { name: 'Packs' })).getByRole('button', { name: 'Deep' }),
        );
        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await user.type(composer, 'Start the notes{Enter}');

        await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
        expect(sentBody(thread.requests)).toContain(`"model":"${GPT}"`);
        expect(sentBody(thread.requests)).toContain('"providerOptions":{"openai":{"reasoningEffort":"high"}}');
        expect(created[0]).toMatchObject({ metadata: { sessionModel: { packId: 'deep' } } });
      });

      it('retries a failed first send on the thread the draft created, saving the pick changed since', async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults();
        const created = serveThreadCreation();
        let sendDown = true;
        const attempts = { count: 0 };
        const saved: unknown[] = [];
        // Once the outage ends, the send falls through to the thread served above.
        server.use(
          http.post(`${AGENT_URL}/send-message`, () => {
            attempts.count += 1;
            return sendDown ? new HttpResponse(null, { status: 500 }) : undefined;
          }),
          http.get(`${TEST_BASE_URL}/api/memory/threads/thread-new`, () =>
            HttpResponse.json({ id: 'thread-new', resourceId: RESOURCE, metadata: { sessionModel: {} } }),
          ),
          http.patch(`${TEST_BASE_URL}/api/memory/threads/thread-new`, async ({ request }) => {
            saved.push(await request.json());
            return HttpResponse.json({ id: 'thread-new', resourceId: RESOURCE });
          }),
        );
        renderSession(undefined, undefined, undefined, draftHost);
        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await user.type(composer, 'Start the notes{Enter}');
        await waitFor(() => expect(attempts.count).toBe(1));

        sendDown = false;
        await user.click(await screen.findByRole('button', { name: 'Session model' }));
        await user.click(
          within(await screen.findByRole('region', { name: 'Packs' })).getByRole('button', { name: 'Deep' }),
        );
        await user.clear(composer);
        await user.type(composer, 'Start the notes{Enter}');

        await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
        expect(created).toHaveLength(1);
        expect(saved).toEqual([expect.objectContaining({ metadata: { sessionModel: { packId: 'deep' } } })]);
        expect(thread.requests.find(request => request.path === 'send-message')?.body).toMatchObject({
          threadId: 'thread-new',
        });
        expect(sentBody(thread.requests)).toContain(`"model":"${GPT}"`);
      });

      it('keeps the composer focusable while a card draft waits on its model, and starts it once', async () => {
        const user = userEvent.setup();
        serveThread([]);
        const defaults = Promise.withResolvers<void>();
        servePersonalDefaults(null, defaults.promise);
        const start = vi.fn(() => Promise.resolve());
        renderSession(
          <SessionView emptyState={<p>No messages yet</p>} start={{ ready: true, start }} />,
          undefined,
          undefined,
          draftHost,
        );
        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await user.type(composer, 'Start the notes{Enter}');
        expect(await screen.findByRole('button', { name: 'Send message' })).toHaveProperty(
          'title',
          'Starting session…',
        );

        expect(composer).toHaveProperty('disabled', false);
        expect(composer).toHaveProperty('readOnly', true);
        await user.type(composer, ' and more{Enter}');
        expect(composer).toHaveProperty('value', 'Start the notes');

        await act(async () => defaults.resolve());
        await waitFor(() => expect(start).toHaveBeenCalled());
        expect(start).toHaveBeenCalledTimes(1);
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Start the notes' }));
      });

      it('runs on the personal thinking default when the thread picked no level', async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults('high');
        server.use(
          http.get(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, () =>
            HttpResponse.json({
              id: THREAD,
              title: 'Notes',
              resourceId: RESOURCE,
              metadata: { sessionModel: { modelId: GPT } },
            }),
          ),
        );
        renderSession();
        await thread.ready();

        await user.click(await screen.findByRole('button', { name: 'Session model' }));
        expect(await screen.findByRole('group', { name: 'Thinking: High (Personal default)' })).toBeTruthy();
        await user.keyboard('{Escape}');

        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
        await user.type(composer, 'Ship it{Enter}');

        await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
        expect(sentBody(thread.requests)).toContain('"providerOptions":{"openai":{"reasoningEffort":"high"}}');
      });

      it('shows the agent deciding the thinking when no level is picked anywhere, and sends none', async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults();
        serveThreadModel({ modelId: GPT });
        renderSession();
        await thread.ready();

        await user.click(await screen.findByRole('button', { name: 'Session model' }));
        const thinking = await screen.findByRole('group', { name: 'Thinking: Default (Agent default)' });
        expect(within(thinking).getByText('Default (Agent default)')).toBeTruthy();
        await user.keyboard('{Escape}');
        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
        await user.type(composer, 'Ship it{Enter}');

        await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
        expect(sentBody(thread.requests)).not.toContain('providerOptions');
      });

      it('waits for slow model defaults, then sends on the pack the thread picked', async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        const defaults = Promise.withResolvers<void>();
        servePersonalDefaults(null, defaults.promise);
        serveThreadModel({ packId: 'deep' });
        renderSession();
        await thread.ready();

        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
        await user.type(composer, 'Ship it{Enter}');
        defaults.resolve();

        await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
        expect(sentBody(thread.requests)).toContain(`"model":"${GPT}"`);
      });

      it("shows the failure and sends nothing when the model defaults can't be read", async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults();
        server.use(
          http.get(`${TEST_BASE_URL}/web/config/default-model`, () => new HttpResponse(null, { status: 500 })),
        );
        serveThreadModel({ packId: 'deep' });
        renderSession();
        await thread.ready();

        expect(await screen.findByLabelText('Model unavailable')).toBeTruthy();
        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
        await user.type(composer, 'Ship it{Enter}');

        expect(await screen.findByText('Unable to load your model defaults. Try again.')).toBeTruthy();
        expect(thread.requests.map(request => request.path)).not.toContain('send-message');
      });

      it("still sends a thread that picked its own model and level when the model defaults can't be read", async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults();
        server.use(
          http.get(`${TEST_BASE_URL}/web/config/default-model`, () => new HttpResponse(null, { status: 500 })),
        );
        serveThreadModel({ modelId: SONNET, thinkingLevel: 'high' });
        renderSession();
        await thread.ready();

        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
        await user.type(composer, 'Ship it{Enter}');

        await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
        expect(sentBody(thread.requests)).toContain(`"model":"${SONNET}"`);
      });

      it("changes the level of a thread pinned to its own model when the model defaults can't be read", async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults();
        server.use(
          http.get(`${TEST_BASE_URL}/web/config/default-model`, () => new HttpResponse(null, { status: 500 })),
        );
        serveThreadModel({ modelId: SONNET, thinkingLevel: 'high' });
        const patches: Array<{ metadata: Record<string, unknown> }> = [];
        server.use(
          http.patch(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, async ({ request }) => {
            const body = (await request.json()) as { metadata: Record<string, unknown> };
            patches.push(body);
            return HttpResponse.json({ id: THREAD, title: 'Notes', resourceId: RESOURCE, metadata: body.metadata });
          }),
        );
        renderSession();
        await thread.ready();

        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
        await user.type(composer, '/think low{Enter}');

        await waitFor(() => expect(patches).toHaveLength(1));
        expect(patches[0].metadata).toEqual({ sessionModel: { modelId: SONNET, thinkingLevel: 'low' } });
        expect(screen.queryByText('Unable to load your model defaults. Try again.')).toBeNull();
      });

      it("sends nothing on the defaults read before when the model defaults can't be read again", async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults();
        serveThreadModel({ packId: 'deep' });
        const { queryClient } = renderSession();
        await thread.ready();
        await waitFor(() => expect(queryClient.getQueryState(factoryWebKeys.defaultModel())?.status).toBe('success'));

        server.use(
          http.get(`${TEST_BASE_URL}/web/config/default-model`, () => new HttpResponse(null, { status: 500 })),
        );
        await act(() => queryClient.refetchQueries({ queryKey: factoryWebKeys.defaultModel() }));
        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
        await user.type(composer, 'Ship it{Enter}');

        expect(await screen.findByText('Unable to load your model defaults. Try again.')).toBeTruthy();
        expect(thread.requests.map(request => request.path)).not.toContain('send-message');
      });

      it('sends on the agent model without reading model defaults when the host passes none', async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        let defaultsReads = 0;
        server.use(
          http.get(`${TEST_BASE_URL}/web/config/default-model`, () => {
            defaultsReads += 1;
            return new HttpResponse(null, { status: 500 });
          }),
        );
        renderWithProviders(
          <SessionHostContext.Provider value={host}>
            <SidebarProvider>
              <OverlaysProvider>
                <ManagedAgentSessionProvider
                  agentId={AGENT}
                  resourceId={RESOURCE}
                  threadId={THREAD}
                  baseUrl={TEST_BASE_URL}
                >
                  <SessionView emptyState={<p>No messages yet</p>} />
                </ManagedAgentSessionProvider>
              </OverlaysProvider>
            </SidebarProvider>
          </SessionHostContext.Provider>,
        );
        await thread.ready();

        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
        await user.type(composer, 'Ship it{Enter}');

        await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-message'));
        expect(sentBody(thread.requests)).not.toContain('"model"');
        expect(defaultsReads).toBe(0);
      });

      it('pins the thread to its pack model when the thinking level resets before the thread has loaded', async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults();
        const threadLoaded = Promise.withResolvers<void>();
        serveThreadModel({ packId: 'deep' }, threadLoaded.promise);
        const patches: Array<{ metadata: Record<string, unknown> }> = [];
        server.use(
          http.patch(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, async ({ request }) => {
            const body = (await request.json()) as { metadata: Record<string, unknown> };
            patches.push(body);
            return HttpResponse.json({ id: THREAD, title: 'Notes', resourceId: RESOURCE, metadata: body.metadata });
          }),
        );
        renderSession();
        await thread.ready();

        const composer = await within(await screen.findByRole('region', { name: 'Thread composer' })).findByRole(
          'textbox',
        );
        await waitFor(() => expect(composer.getAttribute('aria-disabled')).not.toBe('true'));
        await user.type(composer, '/think default{Enter}');
        threadLoaded.resolve();

        await waitFor(() => expect(patches).toHaveLength(1));
        expect(patches[0].metadata).toEqual({ sessionModel: { modelId: GPT } });
      });

      it('says only the first model of a pack runs, since a send carries one model', async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        servePersonalDefaults();
        renderSession();
        await thread.ready();

        await user.click(await screen.findByRole('button', { name: 'Session model' }));
        const packs = await screen.findByRole('region', { name: 'Packs' });
        expect(within(packs).getByText('Only the first model in each pack runs here.')).toBeTruthy();
      });

      it('pins the model a handoff starts the thread on', async () => {
        const user = userEvent.setup();
        const thread = serveThread([]);
        const patches: unknown[] = [];
        const sessionModel = { modelId: GPT, thinkingLevel: 'low' };
        server.use(
          http.patch(`${TEST_BASE_URL}/api/memory/threads/${THREAD}`, async ({ request }) => {
            patches.push(await request.json());
            return HttpResponse.json({ id: THREAD, title: 'Notes', resourceId: RESOURCE, metadata: { sessionModel } });
          }),
        );
        function Handoff() {
          const { model } = useChatSessionActions();
          return (
            <button onClick={() => void model?.setSelection({ kind: 'model', modelId: GPT, thinkingLevel: 'low' })}>
              Start on GPT
            </button>
          );
        }
        renderSession(<Handoff />);
        await thread.ready();

        await user.click(screen.getByRole('button', { name: 'Start on GPT' }));

        await waitFor(() => expect(patches).toHaveLength(1));
        expect(patches[0]).toMatchObject({ metadata: { sessionModel } });
      });
    });
  });

  describe('a Code Mode program in the transcript', () => {
    const code = 'const issue = await tools["linear.get_issue"]({ id: "COR-1683" });\nreturn issue.state;';
    const getIssue: CodeModeToolCall = {
      key: 'k1',
      tool: 'linear.get_issue',
      status: 'success',
      input: { id: 'COR-1683' },
      durationMs: 12,
    };

    const program = (
      invocation: { state: 'call' } | { state: 'result'; result: CodeModeResult },
      metadata?: MastraDBMessage['content']['metadata'],
    ): MastraDBMessage => ({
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
            toolInvocation: { ...invocation, toolCallId: 'call-1', toolName: 'execute', args: { code } },
          },
        ],
        ...(metadata ? { metadata } : {}),
      },
    });

    /** The program parked on a nested call, as core stores it on the message. */
    const parkedOn = (suspension: CodeModeSuspension, resumeSchema: object) =>
      program(
        { state: 'call' },
        {
          suspendedTools: {
            'call-1': {
              toolCallId: 'call-1',
              toolName: 'execute',
              args: { code },
              suspendPayload: suspension,
              resumeSchema: JSON.stringify(resumeSchema),
            },
          },
        },
      );

    const callRows = async () =>
      within(await screen.findByTestId('code-mode-calls'))
        .getAllByTestId('code-mode-call')
        .map(row => [within(row).getByText(/^(linear\.|ask_user)/).textContent, row.getAttribute('data-call-status')]);

    it('lists the calls a finished program made inside its row', async () => {
      const user = userEvent.setup();
      const thread = serveThread([
        question,
        program({
          state: 'result',
          result: {
            success: true,
            result: { state: 'open', comments: 0 },
            toolCalls: [
              getIssue,
              { key: 'k2', tool: 'linear.list_comments', status: 'error', error: { message: 'Rate limited' } },
            ],
          },
        }),
      ]);
      renderSession();
      await thread.ready();

      await user.click(await screen.findByRole('button', { name: /execute/i }));

      expect(await callRows()).toEqual([
        ['linear.get_issue', 'success'],
        ['linear.list_comments', 'error'],
      ]);
      // The program is highlighted as code, as in Studio.
      await waitFor(() =>
        expect(screen.getByTestId('code-mode-program').querySelector('code span[class]')).not.toBeNull(),
      );
      // An object result opens in the JSON viewer, not as flat text.
      expect(within(screen.getByTestId('code-mode-result')).getByRole('textbox', { name: 'Code editor' })).toBeTruthy();
    });

    it.each([
      [0, '0'],
      [false, 'false'],
      [null, 'null'],
      ['', ''],
    ])('shows a program that returned %j as that value', async (value, shown) => {
      const user = userEvent.setup();
      const thread = serveThread([
        question,
        program({ state: 'result', result: { success: true, result: value, toolCalls: [getIssue] } }),
      ]);
      renderSession();
      await thread.ready();

      await user.click(await screen.findByRole('button', { name: /execute/i }));

      expect((await screen.findByTestId('code-mode-result')).textContent).toBe(shown);
    });

    it("answers a nested ask_user with ask_user's own card and resumes the program with that answer", async () => {
      const user = userEvent.setup();
      const thread = serveThread([
        question,
        parkedOn(
          {
            type: 'code-mode-suspended',
            checkpoint: 'ckpt-1',
            call: { key: 'k2', tool: 'ask_user' },
            suspendPayload: {
              question: 'Which team should own COR-1683?',
              options: [{ label: 'Platform' }, { label: 'Growth' }],
            },
            toolCalls: [getIssue],
          },
          { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        ),
      ]);
      renderSession();
      await thread.ready();
      // ask_user's card: the question with the options to pick from; no schema form.
      const options = await screen.findByRole('radiogroup', { name: 'Which team should own COR-1683?' });
      expect(within(options).getByRole('radio', { name: 'Growth' })).toBeTruthy();
      expect(screen.queryByTestId('tool-resume')).toBeNull();
      // The program's row stays above it, with the call it is parked on.
      await user.click(screen.getByRole('button', { name: /execute/i }));
      expect(await callRows()).toEqual([
        ['linear.get_issue', 'success'],
        ['ask_user', 'suspended'],
      ]);

      // A suggested answer submits as soon as it is picked.
      await user.click(within(options).getByRole('radio', { name: 'Platform' }));

      await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-tool-approval'));
      expect(thread.requests.find(request => request.path === 'send-tool-approval')?.body).toMatchObject({
        toolCallId: 'call-1',
        approved: true,
        resumeData: 'Platform',
        threadId: THREAD,
      });
    });

    it('answers a nested ask_user whose question was capped through its resume schema', async () => {
      const user = userEvent.setup();
      const thread = serveThread([
        question,
        parkedOn(
          {
            type: 'code-mode-suspended',
            checkpoint: 'ckpt-1',
            call: { key: 'k2', tool: 'ask_user' },
            // Code Mode caps a large suspend payload to a truncated JSON string.
            suspendPayload: '{"question":"Which team should own COR-1683?","options":[{"label":"Platform"},…',
            toolCalls: [getIssue],
          },
          { type: 'string' },
        ),
      ]);
      renderSession();
      await thread.ready();

      const form = await screen.findByRole('region', { name: 'Answer ask_user' });
      await user.type(within(form).getByRole('textbox', { name: /input/i }), 'Platform');
      await user.click(within(form).getByRole('button', { name: 'Resume' }));

      await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-tool-approval'));
      expect(thread.requests.find(request => request.path === 'send-tool-approval')?.body).toMatchObject({
        toolCallId: 'call-1',
        approved: true,
        resumeData: 'Platform',
      });
    });

    it('draws the program row once when it is parked on a nested request_access', async () => {
      const thread = serveThread([
        question,
        parkedOn(
          {
            type: 'code-mode-suspended',
            checkpoint: 'ckpt-1',
            call: { key: 'k2', tool: 'request_access' },
            // What request_access suspends with.
            suspendPayload: { kind: 'sandbox_access_request', path: '/repo/secrets', reason: 'Read the deploy key' },
            toolCalls: [getIssue],
          },
          { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        ),
      ]);
      renderSession();
      await thread.ready();

      expect(await screen.findByRole('button', { name: 'Allow access to /repo/secrets' })).toBeTruthy();
      expect(screen.getAllByRole('button', { name: /execute/i })).toHaveLength(1);
      expect(screen.queryByRole('region', { name: /^Answer / })).toBeNull();
    });

    it("answers any other nested tool through its resume schema's form", async () => {
      const user = userEvent.setup();
      const thread = serveThread([
        question,
        parkedOn(
          {
            type: 'code-mode-suspended',
            checkpoint: 'ckpt-1',
            call: { key: 'k2', tool: 'pick_size' },
            suspendPayload: { question: 'Which size?' },
            toolCalls: [getIssue],
          },
          { type: 'object', properties: { size: { type: 'string' } } },
        ),
      ]);
      renderSession();
      await thread.ready();

      const form = await screen.findByRole('region', { name: 'Answer pick_size' });
      await user.type(within(form).getByRole('textbox', { name: /size/i }), 'L');
      await user.click(within(form).getByRole('button', { name: 'Resume' }));

      await waitFor(() => expect(thread.requests.map(request => request.path)).toContain('send-tool-approval'));
      expect(thread.requests.find(request => request.path === 'send-tool-approval')?.body).toMatchObject({
        toolCallId: 'call-1',
        approved: true,
        resumeData: { size: 'L' },
      });
    });
  });
});
