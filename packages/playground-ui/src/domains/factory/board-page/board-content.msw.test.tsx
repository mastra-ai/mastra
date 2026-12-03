// @vitest-environment jsdom
import '@/test/inert-resize-observer';
import type {
  BoardCatalogResponse,
  BoardPhasesResponse,
  FactoryDecisionPage,
  InstalledBoardInfo,
  IntakeRouteListResponse,
  ReplaceBoardBody,
  RunQueueResponse,
  SessionActivityResponse,
  StoredBoardResponse,
  WireAuditPage,
  WorkItemFilterOptionsResponse,
} from '@mastra/client-js';
import { MastraClient } from '@mastra/client-js';
import { factoryKeys, useBoardCatalog } from '@mastra/react/hooks/factory';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import type { BoardNavigation } from '../board/board-navigation';
import { BoardNavigationProvider } from '../board/board-navigation-provider';
import { BoardContent } from './board-content';
import type { BoardHost } from './board-content';
import { prefetchBoardContent } from './prefetch-board-content';
import { server } from '@/test/msw-server';
import { makeWrapper, renderWithProviders, TEST_BASE_URL } from '@/test/render';

const FP = 'fp-1';
const API = `${TEST_BASE_URL}/web/factory/projects/${FP}`;

const definition: InstalledBoardInfo = {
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

const card: NonNullable<BoardPhasesResponse['workItems']>[number] = {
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

const host: BoardHost = {
  viewer: { userId: 'u1', name: 'Ada' },
  filterSources: { connectedSources: new Set() },
  intake: { fed: true, unrouted: false, isPending: false },
};

const navigation: BoardNavigation = {
  LinkComponent: 'a',
  navigate: () => {},
  cardHref: cardId => `/cards/${cardId}`,
  sessionHref: session => `/threads/${session.threadId}`,
  boardHref: boardId => `/boards/${boardId}`,
  boardCardHref: (boardId, cardId) => `/boards/${boardId}?item=${cardId}`,
  boardConfigHref: boardId => `/boards/${boardId}/config`,
  newIntakeRuleHref: boardId => `/boards/${boardId}/config?rule=new`,
  intakeSettingsHref: () => '/settings/intake',
  searchParams: new URLSearchParams(),
  replaceSearchParams: () => {},
};

function serveBoard(board: InstalledBoardInfo = definition, agents?: BoardCatalogResponse['agents']) {
  server.use(
    http.get(`${API}/boards/work/phases`, () =>
      HttpResponse.json({
        phases: board.phases.map(phase =>
          phase.id === 'backlog'
            ? { phase: phase.id, total: 1, cards: [{ id: 'w1', version: 'v1' }] }
            : { phase: phase.id, total: 0, cards: [] },
        ),
        related: [],
        relatedTotal: 0,
        boardTotal: 1,
        matchingTotal: 1,
        workItems: [card],
      } satisfies BoardPhasesResponse),
    ),
    http.get(`${API}/boards`, () =>
      HttpResponse.json({ boards: [board], ...(agents ? { agents } : {}) } satisfies BoardCatalogResponse),
    ),
    // The phase card reads the stored board to switch how the phase starts.
    http.get(`${API}/boards/work`, () =>
      HttpResponse.json({
        board: {
          key: board.id,
          name: board.title,
          description: null,
          phases: board.phases.map(phase => ({ key: phase.id, name: phase.title, kind: phase.kind })),
          revision: 1,
          source: 'stored',
          editable: true,
          problems: [],
        },
        canEdit: true,
      } satisfies StoredBoardResponse),
    ),
    http.get(`${API}/intake-routes`, () =>
      HttpResponse.json({ intakeRoutes: [], canEdit: true } satisfies IntakeRouteListResponse),
    ),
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
    http.get(`${API}/audit`, () => HttpResponse.json({ events: [], actors: {} } satisfies WireAuditPage)),
    http.get(`${API}/work-items/filter-options`, () =>
      HttpResponse.json({ actorIds: [], people: [], labels: [] } satisfies WorkItemFilterOptionsResponse),
    ),
  );
}

describe('BoardContent', () => {
  describe('when the host mounts a board with a card in its first phase', () => {
    it('shows each phase and the card under it', async () => {
      serveBoard();
      renderWithProviders(
        <BoardNavigationProvider value={navigation}>
          <BoardContent factoryProjectId={FP} kind="work" definition={definition} host={host} />
        </BoardNavigationProvider>,
      );

      expect(await screen.findByText('Fix the login redirect')).toBeTruthy();
      expect(screen.getAllByText('Backlog').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Build').length).toBeGreaterThan(0);
    });
  });

  describe('when the host prefetches the board it knows from its URL while the catalog is out', () => {
    /** Mounts the board once the catalog names it, as a host does. */
    function CatalogGatedBoard() {
      const board = useBoardCatalog(FP).data?.find(candidate => candidate.id === 'work');
      if (!board) return <p>Loading board</p>;
      return (
        <BoardNavigationProvider value={navigation}>
          <BoardContent factoryProjectId={FP} kind="work" definition={board} host={host} />
        </BoardNavigationProvider>
      );
    }

    it("sends the board's reads before the catalog answers, and the board opens on them", async () => {
      serveBoard();
      const catalog = Promise.withResolvers<void>();
      server.use(
        http.get(`${API}/boards`, async () => {
          await catalog.promise;
          return HttpResponse.json({ boards: [definition] } satisfies BoardCatalogResponse);
        }),
        http.get(`${API}/work-items/filter-options`, () =>
          HttpResponse.json({ actorIds: ['u2'], people: [], labels: [] } satisfies WorkItemFilterOptionsResponse),
        ),
      );
      const reads: URL[] = [];
      const record = ({ request }: { request: Request }) => void reads.push(new URL(request.url));
      server.events.on('request:start', record);
      onTestFinished(() => void server.events.removeListener('request:start', record));
      const apiPath = new URL(API).pathname;

      const { wrapper, queryClient } = makeWrapper();
      prefetchBoardContent(queryClient, new MastraClient({ baseUrl: TEST_BASE_URL }).getFactory(FP), {
        board: 'work',
        searchParams: new URLSearchParams(),
      });
      render(<CatalogGatedBoard />, { wrapper });

      // The activity waits only for the people the filters offer, not for the board to mount.
      await vi.waitFor(() =>
        expect(reads.map(read => read.pathname.slice(apiPath.length))).toEqual(
          expect.arrayContaining([
            '/boards/work/phases',
            '/decisions',
            '/run-queue',
            '/session-activity',
            '/intake-routes',
            '/work-items/filter-options',
            '/audit',
          ]),
        ),
      );
      expect(screen.getByText('Loading board')).toBeTruthy();

      catalog.resolve();

      expect(await screen.findByText('Fix the login redirect')).toBeTruthy();
      expect(screen.getAllByText('Backlog').length).toBeGreaterThan(0);
      expect(screen.getAllByText('Build').length).toBeGreaterThan(0);
      // The board read what was prefetched under the same keys: one view of the board, one activity, named people.
      expect(queryClient.getQueryCache().findAll({ queryKey: factoryKeys.boardPhases(FP, 'work') })).toHaveLength(1);
      expect(queryClient.getQueryCache().findAll({ queryKey: ['factory', 'audit', FP] })).toHaveLength(1);
      expect(
        reads.filter(read => read.pathname.endsWith('/audit')).map(read => read.searchParams.get('actorIds')),
      ).not.toContain(null);
    });
  });

  describe('when the board mounts before its filters answer', () => {
    it('reads its activity once, with the people the filters name', async () => {
      serveBoard();
      const filterOptions = Promise.withResolvers<void>();
      server.use(
        http.get(`${API}/work-items/filter-options`, async () => {
          await filterOptions.promise;
          return HttpResponse.json({
            actorIds: ['u2'],
            people: [],
            labels: [],
          } satisfies WorkItemFilterOptionsResponse);
        }),
      );
      const activityReads: URL[] = [];
      const record = ({ request }: { request: Request }) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith('/audit')) activityReads.push(url);
      };
      server.events.on('request:start', record);
      onTestFinished(() => void server.events.removeListener('request:start', record));

      renderWithProviders(
        <BoardNavigationProvider value={navigation}>
          <BoardContent factoryProjectId={FP} kind="work" definition={definition} host={host} />
        </BoardNavigationProvider>,
      );

      expect(await screen.findByText('Fix the login redirect')).toBeTruthy();
      expect(activityReads).toEqual([]);
      filterOptions.resolve();

      await vi.waitFor(() => expect(activityReads).not.toEqual([]));
      expect(activityReads.map(read => read.searchParams.get('actorIds'))).toEqual(['u2']);
    });

    it('still reads its activity once, without people, when the filters fail', async () => {
      serveBoard();
      server.use(
        http.get(`${API}/work-items/filter-options`, () =>
          HttpResponse.json({ error: 'unavailable' }, { status: 500 }),
        ),
      );
      const activityReads: URL[] = [];
      const record = ({ request }: { request: Request }) => {
        const url = new URL(request.url);
        if (url.pathname.endsWith('/audit')) activityReads.push(url);
      };
      server.events.on('request:start', record);
      onTestFinished(() => void server.events.removeListener('request:start', record));

      renderWithProviders(
        <BoardNavigationProvider value={navigation}>
          <BoardContent factoryProjectId={FP} kind="work" definition={definition} host={host} />
        </BoardNavigationProvider>,
      );

      expect(await screen.findByText('Fix the login redirect')).toBeTruthy();
      await vi.waitFor(() => expect(activityReads).not.toEqual([]));
      expect(activityReads.map(read => read.searchParams.get('actorIds'))).toEqual([null]);
    });
  });

  describe('when the host runs some phases on its own agents', () => {
    const agents: BoardCatalogResponse['agents'] = [
      { id: 'code-agent', name: 'Code agent' },
      { id: 'support-agent', name: 'Support' },
      { id: 'billing-agent' },
    ];
    const working = { kind: 'working', nextPhases: [], transitions: [] } as const;
    const board: InstalledBoardInfo = {
      ...definition,
      phases: [
        { id: 'backlog', name: 'Backlog', title: 'Backlog', kind: 'resting', nextPhases: ['triage'], transitions: [] },
        { id: 'triage', name: 'Triage', title: 'Triage', ...working, agentId: 'support-agent' },
        { id: 'refund', name: 'Refund', title: 'Refund', ...working, agentId: 'billing-agent', skill: 'refund-order' },
        { id: 'build', name: 'Build', title: 'Build', ...working, agentId: 'code-agent', skill: 'factory-build' },
      ],
    };

    /** The steps of the phase card that hovering the phase's header opens. */
    async function phaseCard(phase: string, header: string) {
      serveBoard(board, agents);
      renderWithProviders(
        <BoardNavigationProvider value={navigation}>
          <BoardContent factoryProjectId={FP} kind="work" definition={board} host={host} />
        </BoardNavigationProvider>,
      );
      await userEvent.setup().hover(await screen.findByRole('link', { name: header }));
      return within(await screen.findByRole('list', { name: `${phase}, step by step` }));
    }

    it('names the agent that works a phase, even one that runs no skill', async () => {
      const card = await phaseCard('Triage', 'Triage runs on Support. Started by hand.');

      expect(card.getByText('Support')).toBeTruthy();
      expect(card.queryByText('Waits for someone')).toBeNull();
    });

    it('names an agent the host gave no name by its id, with the skill it runs', async () => {
      const card = await phaseCard('Refund', 'Refund runs refund-order on billing-agent. Started by hand.');

      expect(card.getByText('billing-agent')).toBeTruthy();
      expect(card.getByText('refund-order')).toBeTruthy();
    });

    it('names no agent on a phase the default agent works', async () => {
      const card = await phaseCard('Build', 'Build runs factory-build. Started by hand.');

      expect(card.getByText('factory-build')).toBeTruthy();
      expect(card.queryByText('code-agent')).toBeNull();
    });

    it('offers to start a phase automatically, and saves the switch turned on as starting on its own', async () => {
      let saved: ReplaceBoardBody | undefined;
      server.use(
        http.patch(`${API}/boards/work`, async ({ request }) => {
          saved = (await request.json()) as ReplaceBoardBody;
          return HttpResponse.json({ error: 'not under test' }, { status: 500 });
        }),
      );
      const card = await phaseCard('Triage', 'Triage runs on Support. Started by hand.');

      const toggle = await card.findByRole('switch', { name: 'Triage: start automatically' });
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(card.getByText('Start automatically')).toBeTruthy();
      expect(card.queryByText('Started by hand')).toBeNull();

      await userEvent.setup().click(toggle);

      await vi.waitFor(() => expect(saved?.phases.find(phase => phase.key === 'triage')?.autoStart).toBe(true));
    });
  });
});
