// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type {
  BoardCatalogResponse,
  InstalledBoardInfo,
  PersonalModelDefaultsResponse,
  SessionActivityResponse,
  WireAuditPage,
  WorkItemActivityResponse,
  WorkItemStartersResponse,
} from '@mastra/client-js';
import {
  useBoardCatalog,
  useFactory,
  useFactoryActivity,
  usePersonalModelDefaults,
  workItemStartersQueryOptions,
} from '@mastra/react/hooks/factory';
import { useQuery } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { forwardRef, useState } from 'react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_ACTIVITY_PERIOD } from '../../activity/activity-model';
import { FactoryActivityBand } from '../../activity/factory-activity-band';
import { activityDepth } from '../../activity/period-activity';
import { SessionView } from '../../session/thread/chat/components/SessionView';
import type { DraftSessionStart } from '../../session/thread/chat/context/DraftSessionStartContext';
import { SessionHostContext } from '../../session/thread/chat/context/SessionHostContext';
import type { SessionHost, SessionLinkProps } from '../../session/thread/chat/context/SessionHostContext';
import { useChatTranscript } from '../../session/thread/chat/context/useChatTranscript';
import { OverlaysProvider } from '../../session/thread/chat/overlays';
import { ManagedAgentSessionProvider } from '../../session/thread/managed-agent/ManagedAgentSessionProvider';
import { DraftStart } from '../draft-start';
import { StarterBoard } from '../starter-board';
import { SidebarProvider } from '@/ds/components/Sidebar';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';

// jsdom has no layout, so it ships no scrollIntoView; the composer's menus call it.
Element.prototype.scrollIntoView = () => {};

const FP = 'fp-1';
const API = `${TEST_BASE_URL}/web/factory/projects/${FP}`;
const AGENT = 'coder';
const AGENT_URL = `${TEST_BASE_URL}/api/agents/${AGENT}`;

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

const starters: WorkItemStartersResponse = {
  failed: 2,
  changesRequested: 0,
  review: { count: 0 },
  undecided: 0,
  untriaged: 0,
  unplannedBugs: 0,
  stale: 0,
};

const cardTimes: WorkItemActivityResponse = {
  total: 4,
  createdAt: [new Date(Date.now() - 60 * 60 * 1000).toISOString()],
  doneAt: [],
};

const sessionActivity: SessionActivityResponse = {
  runningSessionIds: [],
  parkedSessionIds: [],
  cardStatuses: {},
  sessionHeldCardIds: [],
  cards: { working: 1, waiting: 0 },
};

function serveFactory() {
  server.use(
    http.get(`${API}/boards`, () => HttpResponse.json({ boards: [board] } satisfies BoardCatalogResponse)),
    http.get(`${API}/work-items/starters`, () => HttpResponse.json(starters)),
    http.get(`${API}/work-items/activity`, () => HttpResponse.json(cardTimes)),
    http.get(`${API}/audit`, () => HttpResponse.json({ events: [], actors: {} } satisfies WireAuditPage)),
    http.get(`${API}/session-activity`, () => HttpResponse.json(sessionActivity)),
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
  );
}

const TestLink = forwardRef<HTMLAnchorElement, SessionLinkProps>(function TestLink({ returnHere: _, ...props }, ref) {
  return <a ref={ref} {...props} />;
});

const host: SessionHost = {
  factoryProjectId: FP,
  sessionId: 'draft-1',
  threadId: undefined,
  draftSessionId: 'draft-1',
  routeKind: 'draft',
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
  data: {
    viewer: { authEnabled: false },
    createUserSession: () => Promise.reject(new Error('not used')),
    answerParkedApproval: () => Promise.resolve(),
    onSessionTitleChanged: () => Promise.resolve(),
    invalidateSessions: () => Promise.resolve(),
  },
};

function HostedSession({ children }: { children: ReactNode }) {
  return (
    <SessionHostContext.Provider value={host}>
      <SidebarProvider>
        <OverlaysProvider>
          <ManagedAgentSessionProvider
            agentId={AGENT}
            resourceId="user-1"
            threadId={undefined}
            baseUrl={TEST_BASE_URL}
            personalDefaults={usePersonalModelDefaults()}
          >
            {children}
          </ManagedAgentSessionProvider>
        </OverlaysProvider>
      </SidebarProvider>
    </SessionHostContext.Provider>
  );
}

/** A host's new session page: its draft shows its first message at once, then hands it to the session. */
function NewSessionPage({ onStart }: { onStart: (prompt: string) => void }) {
  const { localUser } = useChatTranscript();
  const counts = useQuery(workItemStartersQueryOptions(useFactory(FP)));
  const catalog = useBoardCatalog(FP);
  const [period, setPeriod] = useState(DEFAULT_ACTIVITY_PERIOD);
  const activity = useFactoryActivity(FP, activityDepth(period));
  const start: DraftSessionStart = {
    ready: true,
    start: ({ prompt, files }) => {
      localUser(prompt, false, files);
      onStart(prompt);
    },
  };
  return (
    <SessionView
      start={start}
      emptyState={<p>No messages yet</p>}
      draftStart={
        <DraftStart
          heading="What should we ship, Ada?"
          starters={
            counts.data && (
              <StarterBoard
                board={catalog.data?.find(installed => installed.id === 'work')}
                starters={counts.data}
                now={new Date(counts.dataUpdatedAt)}
              />
            )
          }
        >
          <FactoryActivityBand period={period} onPeriodChange={setPeriod} data={activity} />
        </DraftStart>
      }
    />
  );
}

function renderPage() {
  const onStart = vi.fn<(prompt: string) => void>();
  renderWithProviders(
    <HostedSession>
      <NewSessionPage onStart={onStart} />
    </HostedSession>,
  );
  return { onStart };
}

describe('DraftStart on a new session', () => {
  it('asks what to ship over the composer, with the board’s starters and the week’s activity', async () => {
    serveFactory();

    renderPage();

    expect(await screen.findByRole('heading', { name: 'What should we ship, Ada?' })).toBeTruthy();
    const startersList = await screen.findByRole('list', { name: 'Start from the board' });
    expect(within(startersList).getByText('Failed runs')).toBeTruthy();
    const band = await screen.findByRole('region', { name: 'This week' });
    await waitFor(() => expect(within(band).getByText(/working/)).toBeTruthy());
    expect(screen.queryByText('No messages yet')).toBeNull();
  });

  it('starts the session with a starter’s prompt and hands the page to its transcript', async () => {
    serveFactory();
    const { onStart } = renderPage();

    await userEvent.click(await screen.findByRole('button', { name: 'Debug and retry 2' }));

    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(onStart.mock.calls[0]?.[0]).toMatch(/^Look at the open cards whose last run failed/);
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'What should we ship, Ada?' })).toBeNull());
    expect(screen.getByText(/^Look at the open cards whose last run failed/)).toBeTruthy();
    // The clicked starter left with the draft: typing goes on in the thread's composer.
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  it('keeps the composer focused as its first message hands the page to the transcript', async () => {
    serveFactory();
    const { onStart } = renderPage();

    await userEvent.type(await screen.findByRole('textbox'), 'Fix the login flow{Enter}');

    await waitFor(() => expect(onStart).toHaveBeenCalledWith('Fix the login flow'));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'What should we ship, Ada?' })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  it('leaves out the band while the project has no cards', async () => {
    serveFactory();
    const activityRead = vi.fn<() => void>();
    server.use(
      http.get(`${API}/work-items/activity`, () => {
        activityRead();
        return HttpResponse.json({ total: 0, createdAt: [], doneAt: [] } satisfies WorkItemActivityResponse);
      }),
    );

    renderPage();

    expect(await screen.findByRole('list', { name: 'Start from the board' })).toBeTruthy();
    await waitFor(() => expect(activityRead).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.queryByRole('region', { name: 'This week' })).toBeNull();
  });
});
