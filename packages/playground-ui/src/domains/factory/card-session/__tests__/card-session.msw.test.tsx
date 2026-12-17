// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type {
  BoardCatalogResponse,
  BoardPhasesResponse,
  FactoryDecisionPage,
  InstalledBoardInfo,
  PersonalModelDefaultsResponse,
  RunQueueResponse,
  SessionActivityResponse,
} from '@mastra/client-js';
import {
  factoryKeys,
  useBindCardSession,
  useCardControls,
  useCardSessionPanel,
  useDraftCard,
  usePersonalModelDefaults,
} from '@mastra/react/hooks/factory';
import type { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { forwardRef, useState } from 'react';
import type { ReactNode } from 'react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { CardPanelHostContext } from '../../card-panel/card-panel-host';
import type { CardPanelHost } from '../../card-panel/card-panel-host';
import { SessionView } from '../../session/thread/chat/components/SessionView';
import { SessionHostContext, useSessionHost } from '../../session/thread/chat/context/SessionHostContext';
import type {
  SessionHost,
  SessionHostData,
  SessionLinkProps,
} from '../../session/thread/chat/context/SessionHostContext';
import { OverlaysProvider } from '../../session/thread/chat/overlays';
import { ManagedAgentSessionProvider } from '../../session/thread/managed-agent/ManagedAgentSessionProvider';
import { CardDraftView } from '../card-draft-view';
import type { CardDraftStart } from '../card-draft-view';
import { CardSessionFrame } from '../session-frame';
import { useCardDraftStart } from '../use-card-draft-start';
import type { CardDraftSession, CardDraftStartOptions } from '../use-card-draft-start';
import { useContinuedCardDraftId, useDraftedCardId, useDraftedCardView } from '../use-drafted-card';
import { SidebarProvider } from '@/ds/components/Sidebar';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

// jsdom has no layout, so it ships no scrollIntoView; the composer's menus call it.
Element.prototype.scrollIntoView = () => {};

const FP = 'fp-1';
const API = `${TEST_BASE_URL}/web/factory/projects/${FP}`;
const AGENT = 'coder';
const AGENT_URL = `${TEST_BASE_URL}/api/agents/${AGENT}`;
const THREAD = 'thread-1';

const board: InstalledBoardInfo = {
  id: 'work',
  name: 'Work',
  title: 'Work',
  initialPhase: 'backlog',
  phases: [
    {
      id: 'backlog',
      name: 'Backlog',
      title: 'Backlog',
      kind: 'resting',
      nextPhases: ['build'],
      transitions: [{ outcome: null, to: 'build' }],
    },
    { id: 'build', name: 'Build', title: 'Build', kind: 'working', nextPhases: [], transitions: [] },
  ],
};

type WireCard = NonNullable<BoardPhasesResponse['workItems']>[number];

const card: WireCard = {
  id: 'w1',
  orgId: 'org',
  createdBy: 'u1',
  factoryProjectId: FP,
  externalSource: null,
  parentWorkItemId: null,
  title: 'Fix the login redirect',
  stages: ['backlog'],
  stageHistory: [],
  sessions: {},
  metadata: null,
  revision: 1,
  version: 'v1',
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
};

// A host with no repository, no pull request subscriptions and no project record, as a managed app.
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

function sessionHost(overrides: Partial<SessionHost>): SessionHost {
  return {
    factoryProjectId: FP,
    sessionId: undefined,
    threadId: undefined,
    draftSessionId: undefined,
    routeKind: 'none',
    location: { pathname: '/', search: '', state: null },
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
    ...overrides,
  };
}

const cardPanelHost: CardPanelHost = {
  LinkComponent: 'a',
  relatedCardHref: item => `/cards/${item.id}`,
};

function serveCard(served: WireCard) {
  server.use(
    http.get(`${API}/work-items`, () => HttpResponse.json({ workItems: [served] })),
    http.get(`${API}/boards`, () => HttpResponse.json({ boards: [board] } satisfies BoardCatalogResponse)),
    http.get(`${API}/decisions`, () => HttpResponse.json({ decisions: [] } satisfies FactoryDecisionPage)),
    http.get(`${API}/run-queue`, () =>
      HttpResponse.json({
        slots: null,
        running: 0,
        claimed: [],
        queuedCount: 0,
        queuedByLane: { automated: 0, interactive: 0 },
        queued: [],
      } satisfies RunQueueResponse),
    ),
    http.get(`${API}/session-activity`, () =>
      HttpResponse.json({
        runningSessionIds: [],
        parkedSessionIds: [],
        cardStatuses: {},
        sessionHeldCardIds: [],
        cards: { working: 0, waiting: 0 },
      } satisfies SessionActivityResponse),
    ),
    http.post(
      `${AGENT_URL}/threads/subscribe`,
      () => new HttpResponse(new ReadableStream<Uint8Array>(), { headers: { 'content-type': 'text/event-stream' } }),
    ),
    http.get(`${AGENT_URL}/threads/:threadId/objective`, () => HttpResponse.json({})),
    http.get(`${TEST_BASE_URL}/web/config/models`, () => HttpResponse.json({ models: [] })),
    http.get(`${TEST_BASE_URL}/web/config/default-model`, () =>
      HttpResponse.json({
        modelId: null,
        thinkingLevel: null,
        modelPacks: [],
        defaultModelPackId: null,
      } satisfies PersonalModelDefaultsResponse),
    ),
    http.get(`${TEST_BASE_URL}/api/memory/threads`, () =>
      HttpResponse.json({ threads: [], total: 0, page: 0, perPage: 100, hasMore: false }),
    ),
    http.get(`${TEST_BASE_URL}/api/memory/threads/:threadId`, () =>
      HttpResponse.json({ id: THREAD, title: 'Notes', resourceId: 'user-1' }),
    ),
  );
}

/** The managed session as a host mounts it: the host reads the person's model defaults and hands them down. */
function HostedSession({ threadId, children }: { threadId: string | undefined; children: ReactNode }) {
  return (
    <ManagedAgentSessionProvider
      agentId={AGENT}
      resourceId="user-1"
      threadId={threadId}
      baseUrl={TEST_BASE_URL}
      personalDefaults={usePersonalModelDefaults()}
    >
      {children}
    </ManagedAgentSessionProvider>
  );
}

function hostTree(host: SessionHost, children: ReactNode) {
  return (
    <SessionHostContext.Provider value={host}>
      <SidebarProvider>
        <OverlaysProvider>
          <HostedSession threadId={host.threadId}>
            <CardPanelHostContext.Provider value={cardPanelHost}>{children}</CardPanelHostContext.Provider>
          </HostedSession>
        </OverlaysProvider>
      </SidebarProvider>
    </SessionHostContext.Provider>
  );
}

function renderHost(host: SessionHost, children: ReactNode) {
  return renderWithProviders(hostTree(host, children));
}

const draftStart = (): CardDraftStart => ({ ready: true, start: vi.fn(), ownsSession: () => false });

const draftHost = () => sessionHost({ routeKind: 'card-draft', workItemId: 'w1', draftSessionId: 'draft-1' });

function CardDraftPage() {
  const panel = useCardSessionPanel(FP, {
    workItemId: 'w1',
    sessionId: undefined,
    threadId: undefined,
    viewerId: undefined,
  });
  const { item, board } = useDraftCard(FP, 'w1');
  const controls = useCardControls(FP, undefined, { runQueue: true });
  return (
    <CardSessionFrame panel={panel}>
      {item ? (
        <CardDraftView
          item={item}
          board={board}
          start={draftStart()}
          controls={controls}
          emptyThreadState={<p>No messages yet</p>}
        />
      ) : (
        <CardDraftView.Skeleton />
      )}
    </CardSessionFrame>
  );
}

function CardThreadPage() {
  const panel = useCardSessionPanel(FP, {
    workItemId: undefined,
    sessionId: THREAD,
    threadId: THREAD,
    viewerId: undefined,
  });
  return (
    <CardSessionFrame panel={panel} workspacePath={THREAD}>
      <SessionView emptyState={<p>No messages yet</p>} />
    </CardSessionFrame>
  );
}

function CardDraftStartPage({ createSession }: Pick<CardDraftStartOptions, 'createSession'>) {
  const { item, board } = useDraftCard(FP, 'w1');
  const bindSession = useBindCardSession(FP);
  const start = useCardDraftStart(item, { ready: true, createSession, bindSession });
  return item ? (
    <CardDraftView item={item} board={board} start={start} emptyThreadState={<p>No messages yet</p>} />
  ) : (
    <CardDraftView.Skeleton />
  );
}

/** A host's session route: the card's draft it opened on, kept once the thread the draft started owns the route. */
function DraftedCardRoute() {
  const draftedCardId = useDraftedCardId();
  if (!draftedCardId) return <SessionView emptyState={<p>No messages yet</p>} />;
  return <DraftedCardPage workItemId={draftedCardId} />;
}

function DraftedCardPage({ workItemId }: { workItemId: string }) {
  const draft = useDraftCard(FP, workItemId);
  const view = useDraftedCardView(draft);
  switch (view.kind) {
    case 'error':
      return <CardDraftView.Error message={view.error.message} onRetry={view.retry} />;
    case 'not-found':
      return <CardDraftView.NotFound />;
    case 'loading':
      return <CardDraftView.Skeleton />;
    case 'ready':
      return (
        <CardDraftView
          item={view.item}
          board={draft.board}
          start={draftStart()}
          emptyThreadState={<p>No messages yet</p>}
        />
      );
  }
}

/** A host's frame over whichever route it's on: a card's draft, or a session's thread. */
function RoutedCardSessionFrame() {
  const { workItemId, sessionId, threadId } = useSessionHost();
  const draftedWorkItemId = useContinuedCardDraftId();
  const panel = useCardSessionPanel(FP, { workItemId, sessionId, threadId, draftedWorkItemId, viewerId: undefined });
  return (
    <CardSessionFrame panel={panel} workspacePath={sessionId}>
      <p>Transcript</p>
    </CardSessionFrame>
  );
}

/** The frame as hosts mount it: above the thread's session, so the draft opening its thread keeps it. */
function frameTree(host: SessionHost) {
  return (
    <SessionHostContext.Provider value={host}>
      <SidebarProvider>
        <CardPanelHostContext.Provider value={cardPanelHost}>
          <RoutedCardSessionFrame />
        </CardPanelHostContext.Provider>
      </SidebarProvider>
    </SessionHostContext.Provider>
  );
}

/** Serves the session's cards only once `release` is called, so the thread's first frame has none. */
function holdSessionCards(sessionCard: WireCard) {
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  server.use(
    http.get(`${API}/work-items`, async ({ request }) => {
      if (!new URL(request.url).searchParams.has('sessionId')) return HttpResponse.json({ workItems: [card] });
      await released;
      return HttpResponse.json({ workItems: [sessionCard] });
    }),
  );
  return release;
}

const otherCard: WireCard = { ...card, id: 'w2', title: 'Tidy the settings page' };

/** Starts whichever card it shows, and switches cards while a start runs. */
function CardDraftStartSwitcher({ createSession }: Pick<CardDraftStartOptions, 'createSession'>) {
  const [workItemId, setWorkItemId] = useState('w1');
  const { item } = useDraftCard(FP, workItemId);
  const start = useCardDraftStart(item, { ready: true, createSession });
  if (!item) return null;
  return (
    <>
      <h1>{item.title}</h1>
      <p>{start.ownsSession('session-w1') ? 'The draft keeps session-w1' : 'The draft opens session-w1'}</p>
      <button
        type="button"
        disabled={!start.ready}
        onClick={() => void Promise.resolve(start.start({ prompt: 'Go', files: [] })).catch(() => {})}
      >
        Start
      </button>
      <button type="button" onClick={() => setWorkItemId(shown => (shown === 'w1' ? 'w2' : 'w1'))}>
        Other card
      </button>
    </>
  );
}

describe('card session', () => {
  it('opens a card with no session on its draft, under the card stage bar', async () => {
    serveCard(card);
    renderHost(draftHost(), <CardDraftPage />);

    expect(await screen.findByRole('heading', { name: 'Fix the login redirect' })).toBeTruthy();
    expect(screen.getByText('No session yet. Your first message starts one.')).toBeTruthy();
    const stageBar = await screen.findByRole('group', { name: 'Card stage' });
    expect(within(stageBar).getByRole('button', { name: 'Change stage from Backlog' })).toBeTruthy();
  });

  it("opens the card's session when someone else already started it", async () => {
    serveCard({ ...card, sessions: { chat: { sessionId: 'session-2', threadId: 'thread-2' } } });
    const host = draftHost();
    renderHost(host, <CardDraftPage />);

    await waitFor(() =>
      expect(host.navigate).toHaveBeenCalledWith('/sessions/thread-2', {
        replace: true,
        state: { continuesTranscript: 'w1' },
      }),
    );
  });

  it("shows the card's stage bar over the session the card holds", async () => {
    serveCard({ ...card, sessions: { chat: { sessionId: THREAD, threadId: THREAD } } });
    const host = sessionHost({ routeKind: 'user-thread', sessionId: THREAD, threadId: THREAD });
    renderHost(host, <CardThreadPage />);

    const stageBar = await screen.findByRole('group', { name: 'Card stage' });
    expect(within(stageBar).getByRole('button', { name: 'Change stage from Backlog' })).toBeTruthy();
  });

  it("notes the board couldn't be read next to the card's stage, which can't be moved", async () => {
    serveCard({ ...card, sessions: { chat: { sessionId: THREAD, threadId: THREAD } } });
    server.use(http.get(`${API}/boards`, () => HttpResponse.json({ error: 'down' }, { status: 500 })));
    const host = sessionHost({ routeKind: 'user-thread', sessionId: THREAD, threadId: THREAD });
    renderHost(host, <CardThreadPage />);

    expect(await screen.findByText("Couldn't load the board")).toBeTruthy();
    const stage = screen.getByRole('group', { name: 'Card stage' });
    expect(within(stage).getByText("Couldn't load the board")).toBeTruthy();
    expect(within(stage).queryByRole('button', { name: /^Change stage/ })).toBeNull();
  });

  it("records the session its first prompt starts on the card once, then opens the session's thread with the prompt", async () => {
    serveCard(card);
    const patches: unknown[] = [];
    server.use(
      http.patch(`${TEST_BASE_URL}/web/factory/work-items/w1`, async ({ request }) => {
        patches.push(await request.json());
        return HttpResponse.json({
          workItem: { ...card, sessions: { chat: { sessionId: 'session-new', threadId: 'thread-new' } } },
        });
      }),
    );
    const createSession = vi.fn<CardDraftStartOptions['createSession']>(async () => ({
      sessionId: 'session-new',
      threadId: 'thread-new',
    }));
    const host = draftHost();
    const user = userEvent.setup();
    renderHost(host, <CardDraftStartPage createSession={createSession} />);

    await user.type(await screen.findByRole('textbox', { name: 'Message' }), 'Fix it');
    await user.keyboard('{Enter}');

    await waitFor(() =>
      expect(host.navigate).toHaveBeenCalledWith('/sessions/thread-new', {
        replace: true,
        state: expect.objectContaining({ handoffPrompt: 'Fix it', continuesTranscript: 'w1' }),
      }),
    );
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(patches).toEqual([
      { sessions: { chat: { sessionId: 'session-new', threadId: 'thread-new', branch: 'factory/item-w1' } } },
    ]);
    // The card now names the session this draft started, so the draft doesn't open it a second time.
    expect(host.navigate).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft over a session its failed start recorded on the card, when a retry fails before creating one', async () => {
    serveCard(card);
    let queryClient: QueryClient | undefined;
    const createSession = vi
      .fn<CardDraftStartOptions['createSession']>()
      .mockImplementationOnce(async (_item, created) => {
        created({ sessionId: 'session-new', threadId: 'thread-new' });
        // The host's server records the session on the card, then the session can't be read.
        server.use(
          http.get(`${API}/work-items`, () =>
            HttpResponse.json({
              workItems: [{ ...card, sessions: { chat: { sessionId: 'session-new', threadId: 'thread-new' } } }],
            }),
          ),
        );
        await queryClient?.invalidateQueries();
        throw new Error('The session could not be read');
      })
      .mockRejectedValueOnce(new Error('Session configuration is not ready'));
    const host = draftHost();
    const user = userEvent.setup();
    ({ queryClient } = renderHost(host, <CardDraftStartPage createSession={createSession} />));

    const composer = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(composer, 'Fix it');
    await user.keyboard('{Enter}');
    expect(await screen.findByText(/The session could not be read/)).toBeTruthy();

    await user.type(composer, 'Fix it');
    await user.keyboard('{Enter}');
    expect(await screen.findByText(/Session configuration is not ready/)).toBeTruthy();
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(host.navigate).not.toHaveBeenCalled();
  });

  it('takes the prompt back and lets the draft retry when the host throws before creating a session', async () => {
    serveCard(card);
    const createSession = vi.fn<CardDraftStartOptions['createSession']>(() => {
      throw new Error('No model is picked');
    });
    const user = userEvent.setup();
    renderHost(draftHost(), <CardDraftStartPage createSession={createSession} />);

    const composer = await screen.findByRole('textbox', { name: 'Message' });
    await user.type(composer, 'Fix it');
    await user.keyboard('{Enter}');
    expect(await screen.findByText(/Could not create the session: No model is picked/)).toBeTruthy();
    // The composer gets the prompt back to send again; the transcript no longer shows it.
    await waitFor(() => expect(screen.queryByText('Fix it', { ignore: 'script, style, textarea' })).toBeNull());

    await user.clear(composer);
    await user.type(composer, 'Fix it');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(2));
  });

  it("leaves the other card's start alone when the card the draft left finishes starting, and opens its thread on return", async () => {
    serveCard(card);
    server.use(
      http.get(`${API}/work-items`, ({ request }) => {
        const ids = new URL(request.url).searchParams.getAll('workItemId');
        return HttpResponse.json({ workItems: [card, otherCard].filter(served => ids.includes(served.id)) });
      }),
    );
    const pending = new Map<string, PromiseWithResolvers<CardDraftSession>>();
    const createSession = vi.fn<CardDraftStartOptions['createSession']>(item => {
      const attempt = Promise.withResolvers<CardDraftSession>();
      pending.set(item.id, attempt);
      return attempt.promise;
    });
    const host = draftHost();
    const user = userEvent.setup();
    renderHost(host, <CardDraftStartSwitcher createSession={createSession} />);

    await screen.findByRole('heading', { name: 'Fix the login redirect' });
    await user.click(screen.getByRole('button', { name: 'Start' }));
    await user.click(screen.getByRole('button', { name: 'Other card' }));
    await screen.findByRole('heading', { name: 'Tidy the settings page' });
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(screen.getByRole('button', { name: 'Start' }).hasAttribute('disabled')).toBe(true);

    await act(async () => pending.get('w1')?.resolve({ sessionId: 'session-w1', threadId: 'session-w1' }));

    expect(screen.getByRole('button', { name: 'Start' }).hasAttribute('disabled')).toBe(true);
    expect(host.navigate).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Other card' }));
    await screen.findByRole('heading', { name: 'Fix the login redirect' });
    expect(screen.getByText('The draft opens session-w1')).toBeTruthy();
  });

  it('says the card no longer exists while the route is still its draft', async () => {
    serveCard(card);
    server.use(http.get(`${API}/work-items`, () => HttpResponse.json({ workItems: [] })));
    renderHost(draftHost(), <DraftedCardRoute />);

    expect(await screen.findByText('This card no longer exists')).toBeTruthy();
  });

  it('keeps the conversation on screen when the card is deleted after its thread owns the route', async () => {
    serveCard(card);
    const { queryClient, rerender } = renderHost(draftHost(), <DraftedCardRoute />);
    const composer = await screen.findByRole('textbox', { name: 'Message' });

    // The draft's start opened its thread: the route is the thread's now, not the card's draft.
    const threadHost = sessionHost({ routeKind: 'user-thread', sessionId: 'session-new', threadId: undefined });
    rerender(hostTree(threadHost, <DraftedCardRoute />));
    server.use(http.get(`${API}/work-items`, () => HttpResponse.json({ workItems: [] })));
    await act(() => queryClient.refetchQueries({ queryKey: factoryKeys.workItem(FP, 'w1') }));
    await waitFor(() => expect(queryClient.getQueryData(factoryKeys.workItem(FP, 'w1'))).toEqual({ workItems: [] }));

    expect(screen.queryByText('This card no longer exists')).toBeNull();
    expect(screen.queryByLabelText('Loading card')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBe(composer);
  });

  it("keeps the card's stage and panel while the thread its first prompt opened reads the session's card", async () => {
    // jsdom lays nothing out; a wide page shows the side panel.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 1200, 800));
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    serveCard(card);
    const { queryClient, rerender } = renderWithProviders(frameTree(draftHost()));
    const stage = await screen.findByRole('group', { name: 'Card stage' });
    const panel = screen.getByRole('complementary', { name: 'Session panel' });

    const release = holdSessionCards({ ...card, sessions: { chat: { sessionId: 'session-new', threadId: THREAD } } });
    const threadHost = sessionHost({
      routeKind: 'user-thread',
      sessionId: 'session-new',
      threadId: THREAD,
      // The state the draft's first prompt navigates with: it names the card it continues.
      location: { pathname: '/sessions/session-new', search: '', state: { continuesTranscript: 'w1' } },
    });
    rerender(frameTree(threadHost));

    expect(screen.getByRole('group', { name: 'Card stage' })).toBe(stage);
    expect(screen.getByRole('complementary', { name: 'Session panel' })).toBe(panel);
    expect(within(panel).getByText('Fix the login redirect')).toBeTruthy();

    release();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByRole('group', { name: 'Card stage' })).toBe(stage);
    expect(within(panel).getByText('Fix the login redirect')).toBeTruthy();
  });

  it("shows the card's stage on a thread its card's draft opened, even where the frame mounts with the thread", async () => {
    serveCard(card);
    holdSessionCards({ ...card, sessions: { chat: { sessionId: 'session-new', threadId: THREAD } } });
    renderWithProviders(
      frameTree(
        sessionHost({
          routeKind: 'user-thread',
          sessionId: 'session-new',
          threadId: THREAD,
          location: { pathname: '/sessions/session-new', search: '', state: { continuesTranscript: 'w1' } },
        }),
      ),
    );

    const stage = await screen.findByRole('group', { name: 'Card stage' });
    expect(within(stage).getByRole('button', { name: 'Change stage from Backlog' })).toBeTruthy();
  });

  it("doesn't show the card it drafted over a session it went to without starting", async () => {
    serveCard(card);
    const { rerender } = renderWithProviders(frameTree(draftHost()));
    await screen.findByRole('group', { name: 'Card stage' });

    holdSessionCards({ ...otherCard, sessions: { chat: { sessionId: 'session-other', threadId: THREAD } } });
    rerender(frameTree(sessionHost({ routeKind: 'user-thread', sessionId: 'session-other', threadId: THREAD })));

    expect(screen.queryByRole('group', { name: 'Card stage' })).toBeNull();
    expect(screen.queryByText('Fix the login redirect')).toBeNull();
  });
});

// A board whose Planning phase a project agent runs, and whose Build phase Factory's default code agent runs.
const agentBoard: InstalledBoardInfo = {
  ...board,
  phases: [
    {
      id: 'backlog',
      name: 'Backlog',
      title: 'Backlog',
      kind: 'resting',
      nextPhases: ['planning'],
      transitions: [{ outcome: null, to: 'planning' }],
    },
    {
      id: 'planning',
      name: 'Planning',
      title: 'Planning',
      kind: 'working',
      context: 'plan',
      agentId: 'gavin',
      nextPhases: ['build'],
      transitions: [{ outcome: null, to: 'build' }],
    },
    {
      id: 'build',
      name: 'Build',
      title: 'Build',
      kind: 'working',
      context: 'work',
      agentId: 'code-agent',
      nextPhases: [],
      transitions: [],
    },
  ],
};

const projectAgents: BoardCatalogResponse['agents'] = [
  { id: 'code-agent', name: 'Code agent' },
  { id: 'gavin', name: 'Gavin' },
];

/** Serves `agentBoard`, with the catalog's agents unless the server is older than phase agents. */
function serveAgentBoard(agents: BoardCatalogResponse['agents']) {
  server.use(
    http.get(`${API}/boards`, () =>
      HttpResponse.json({ boards: [agentBoard], ...(agents ? { agents } : {}) } satisfies BoardCatalogResponse),
    ),
  );
}

const threadHost = (overrides: Partial<SessionHost> = {}) =>
  sessionHost({ routeKind: 'user-thread', sessionId: THREAD, threadId: THREAD, ...overrides });

describe('the agents a card session names', () => {
  it("names the project agent that runs the card's phase in the stage pill, and in its menu", async () => {
    serveCard({ ...card, stages: ['planning'], sessions: { plan: { sessionId: THREAD, threadId: THREAD } } });
    serveAgentBoard(projectAgents);
    const user = userEvent.setup();
    renderHost(threadHost(), <CardThreadPage />);

    const stageBar = await screen.findByRole('group', { name: 'Card stage' });
    const trigger = await within(stageBar).findByRole('button', { name: 'Change stage from Planning, run by Gavin' });
    expect(within(trigger).getByText('Gavin')).toBeTruthy();

    await user.click(trigger);
    expect(await screen.findByRole('menuitemradio', { name: 'Planning, run by Gavin, current stage' })).toBeTruthy();
    // Factory's own code agent runs Build, as it runs every phase that names no agent: nothing to tell apart.
    expect(screen.getByRole('menuitemradio', { name: 'Move to Build' }).textContent).not.toContain('Code agent');
  });

  it("names no agent for a phase Factory's default code agent runs", async () => {
    serveCard({ ...card, stages: ['build'], sessions: { work: { sessionId: THREAD, threadId: THREAD } } });
    serveAgentBoard(projectAgents);
    renderHost(threadHost(), <CardThreadPage />);

    const stageBar = await screen.findByRole('group', { name: 'Card stage' });
    expect(await within(stageBar).findByRole('button', { name: 'Change stage from Build' })).toBeTruthy();
    expect(within(stageBar).queryByText(/Code agent/)).toBeNull();
  });

  it('names no agent when the server is older than phase agents', async () => {
    serveCard({ ...card, stages: ['planning'], sessions: { plan: { sessionId: THREAD, threadId: THREAD } } });
    serveAgentBoard(undefined);
    renderHost(threadHost(), <CardThreadPage />);

    const stageBar = await screen.findByRole('group', { name: 'Card stage' });
    const trigger = await within(stageBar).findByRole('button', { name: 'Change stage from Planning' });
    expect(trigger.textContent).not.toContain('gavin');
  });

  it("names the host's agent at the top left of a session with no card", async () => {
    serveCard(card);
    renderHost(threadHost({ agentName: 'Gavin' }), <CardThreadPage />);

    expect(await screen.findByRole('heading', { level: 1, name: 'Gavin' })).toBeTruthy();
  });

  it("names the host's agent after the card's session title, where the card holds a session per phase", async () => {
    serveCard({
      ...card,
      stages: ['build'],
      sessions: {
        plan: { sessionId: 'session-plan', threadId: 'thread-plan' },
        work: { sessionId: THREAD, threadId: THREAD },
      },
    });
    serveAgentBoard(projectAgents);
    renderHost(threadHost({ agentName: 'Gavin' }), <CardThreadPage />);

    expect(await screen.findByRole('heading', { level: 1, name: 'Build session Gavin' })).toBeTruthy();
  });

  it("names the host's agent over a card's draft, and asks it in the empty composer", async () => {
    serveCard(card);
    renderHost({ ...draftHost(), agentName: 'Gavin' }, <CardDraftPage />);

    expect(await screen.findByRole('heading', { level: 1, name: 'Gavin' })).toBeTruthy();
    const composer = await screen.findByRole('textbox', { name: 'Message' });
    expect(composer.getAttribute('placeholder')).toBe('Ask Gavin');
  });

  it('keeps the header and composer of a host that names no agent', async () => {
    serveCard({
      ...card,
      stages: ['build'],
      sessions: {
        plan: { sessionId: 'session-plan', threadId: 'thread-plan' },
        work: { sessionId: THREAD, threadId: THREAD },
      },
    });
    serveAgentBoard(projectAgents);
    const { unmount } = renderHost(threadHost(), <CardThreadPage />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Build session' })).toBeTruthy();
    unmount();

    serveCard(card);
    renderHost(draftHost(), <CardDraftPage />);
    const composer = await screen.findByRole('textbox', { name: 'Message' });
    expect(composer.getAttribute('placeholder')).toBe('Ask Mastra Code');
    await screen.findByRole('group', { name: 'Card stage' });
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  });
});
