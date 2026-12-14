// @vitest-environment jsdom
import { MastraClient } from '@mastra/client-js';
import type {
  BoardCatalogResponse,
  BoardPhasesRequest,
  FactoryDecisionPage,
  InstalledBoardInfo,
  RunQueueResponse,
  SessionActivityResponse,
} from '@mastra/client-js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { TEST_BASE_URL } from '../../../test/render';
import { factoryKeys } from '../keys';
import { prefetchCardSessionPanel } from '../prefetch-card-session-panel';
import { FEED_STALE_TIME } from '../stale-time';
import { boardCatalogQueryOptions } from '../use-boards';
import { useCardControls } from '../use-card-controls';
import { useDraftCard } from '../use-card-session';
import { useCardSessionPanel } from '../use-card-session-panel';
import { boardPhasesQueryOptions } from '../use-work-items';

const FP = 'fp-1';
const API = `${TEST_BASE_URL}/web/factory/projects/${FP}`;
const factory = new MastraClient({ baseUrl: TEST_BASE_URL }).getFactory(FP);

const board: InstalledBoardInfo = {
  id: 'work',
  name: 'Work',
  title: 'Work',
  initialPhase: 'backlog',
  phases: [{ id: 'backlog', name: 'Backlog', title: 'Backlog', kind: 'resting', nextPhases: [], transitions: [] }],
};

const card = {
  id: 'w1',
  orgId: 'org',
  createdBy: 'u1',
  factoryProjectId: FP,
  externalSource: null,
  parentWorkItemId: null,
  title: 'Fix it',
  stages: ['backlog'],
  stageHistory: [],
  sessions: { chat: { sessionId: 's1', threadId: 't1' } },
  metadata: null,
  revision: 1,
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
};

function servePanel() {
  server.use(
    http.get(`${API}/work-items`, () => HttpResponse.json({ workItems: [card] })),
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
  );
}

function setup() {
  // Frozen so a read the prefetch sent can't turn stale before the panel mounts on a slow machine.
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MastraReactProvider baseUrl={TEST_BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
  return { queryClient, wrapper };
}

const boardView: BoardPhasesRequest = { board: 'work', sort: 'recent', q: '', filters: {}, windows: {} };

/** The board the user clicks a card on, listing `w1` with its body, as the tab first reads it. */
async function openBoard(queryClient: QueryClient) {
  server.use(
    http.get(`${API}/boards/work/phases`, () =>
      HttpResponse.json({
        phases: [{ phase: 'backlog', total: 1, cards: [{ id: 'w1', version: 'v1' }] }],
        related: [],
        boardTotal: 1,
        matchingTotal: 1,
        workItems: [{ ...card, version: 'v1' }],
      }),
    ),
  );
  await queryClient.fetchQuery(boardCatalogQueryOptions(factory));
  await queryClient.fetchQuery(boardPhasesQueryOptions(factory, boardView));
}

/** Answers a read of cards by id with `cards` among them. */
function serveCards(cards: (typeof card)[]) {
  server.use(
    http.get(`${API}/work-items`, ({ request }) => {
      const asked = new URL(request.url).searchParams.getAll('workItemId');
      return HttpResponse.json({ workItems: cards.filter(({ id }) => asked.includes(id)) });
    }),
  );
}

/** The reads of single cards among `sent`. */
const cardReads = (sent: string[]) => sent.filter(read => read.includes('/work-items?'));

/** The reads sent from now on. */
function recordRequests() {
  const sent: string[] = [];
  const record = ({ request }: { request: Request }) => {
    const { pathname, search } = new URL(request.url);
    sent.push(`${request.method} ${pathname}${search}`);
  };
  server.events.on('request:start', record);
  onTestFinished(() => server.events.removeListener('request:start', record));
  return sent;
}

describe('prefetchCardSessionPanel', () => {
  describe("when a card's draft opens", () => {
    it('reads everything its panel and actions show, so they open without a read of their own', async () => {
      servePanel();
      const { queryClient, wrapper } = setup();

      const item = await prefetchCardSessionPanel(queryClient, factory, { workItemId: 'w1' });
      expect(item?.title).toBe('Fix it');

      const sent = recordRequests();
      const { result } = renderHook(
        () => ({
          panel: useCardSessionPanel(FP, {
            workItemId: 'w1',
            sessionId: undefined,
            threadId: undefined,
            viewerId: 'u1',
          }),
          actions: useCardControls(FP, 'u1', { runQueue: true }),
        }),
        { wrapper },
      );

      expect(result.current.panel.draft?.item?.title).toBe('Fix it');
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(result.current.actions.data.runQueue?.running).toBe(0);
      expect(sent).toEqual([]);
    });
  });

  describe("when a session's thread opens", () => {
    it("reads everything its card's panel shows, so it opens without a read of its own", async () => {
      servePanel();
      const { queryClient, wrapper } = setup();

      await prefetchCardSessionPanel(queryClient, factory, { sessionId: 's1' });

      const sent = recordRequests();
      const { result } = renderHook(
        () => useCardSessionPanel(FP, { workItemId: undefined, sessionId: 's1', threadId: 't1', viewerId: 'u1' }),
        { wrapper },
      );

      expect(result.current.sessionCard.item?.title).toBe('Fix it');
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(result.current.controls.data.boards.map(({ id }) => id)).toEqual(['work']);
      expect(sent).toEqual([]);
    });
  });

  describe('when the card opens from the board that lists it', () => {
    it('shows the card at once, without reading it again', async () => {
      servePanel();
      const { queryClient, wrapper } = setup();
      await openBoard(queryClient);

      const sent = recordRequests();
      const { result } = renderHook(() => useDraftCard(FP, 'w1'), { wrapper });

      expect(result.current.item?.title).toBe('Fix it');
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(cardReads(sent)).toEqual([]);
    });

    it('lets the route loader answer with the card, without reading it again', async () => {
      servePanel();
      const { queryClient } = setup();
      await openBoard(queryClient);

      const sent = recordRequests();
      const item = await prefetchCardSessionPanel(queryClient, factory, { workItemId: 'w1' });

      expect(item?.title).toBe('Fix it');
      expect(cardReads(sent)).toEqual([]);
    });

    it('shows the card at once from a board read gone stale, then reads it once for changes', async () => {
      servePanel();
      const { queryClient, wrapper } = setup();
      await openBoard(queryClient);
      vi.setSystemTime(Date.now() + FEED_STALE_TIME + 1);
      serveCards([{ ...card, title: 'Fix it now' }]);

      const sent = recordRequests();
      void prefetchCardSessionPanel(queryClient, factory, { workItemId: 'w1' });
      const { result } = renderHook(() => useDraftCard(FP, 'w1'), { wrapper });

      expect(result.current.item?.title).toBe('Fix it');
      await waitFor(() => expect(result.current.item?.title).toBe('Fix it now'));
      expect(cardReads(sent)).toEqual([`GET /web/factory/projects/${FP}/work-items?workItemId=w1`]);
    });

    it('shows the card at once from a board read a feed event marked changed, then reads it once', async () => {
      servePanel();
      const { queryClient, wrapper } = setup();
      await openBoard(queryClient);
      await queryClient.invalidateQueries({ queryKey: factoryKeys.workItems(FP), refetchType: 'none' });
      serveCards([{ ...card, title: 'Fix it now' }]);

      const sent = recordRequests();
      const { result } = renderHook(() => useDraftCard(FP, 'w1'), { wrapper });

      expect(result.current.item?.title).toBe('Fix it');
      await waitFor(() => expect(result.current.item?.title).toBe('Fix it now'));
      expect(cardReads(sent)).toEqual([`GET /web/factory/projects/${FP}/work-items?workItemId=w1`]);
    });

    it('shows the card as gone once its read finds it deleted', async () => {
      servePanel();
      const { queryClient, wrapper } = setup();
      await openBoard(queryClient);
      vi.setSystemTime(Date.now() + FEED_STALE_TIME + 1);
      serveCards([]);

      const { result } = renderHook(() => useDraftCard(FP, 'w1'), { wrapper });

      await waitFor(() => expect(result.current.card.data).toBeNull());
      expect(result.current.item).toBeUndefined();
    });
  });

  describe('when the card opens from a board that does not list it', () => {
    it('reads the card', async () => {
      servePanel();
      const { queryClient, wrapper } = setup();
      await openBoard(queryClient);
      serveCards([{ ...card, id: 'w2', title: 'Another' }]);

      const sent = recordRequests();
      const { result } = renderHook(() => useDraftCard(FP, 'w2'), { wrapper });

      expect(result.current.item).toBeUndefined();
      await waitFor(() => expect(result.current.item?.title).toBe('Another'));
      expect(cardReads(sent)).toEqual([`GET /web/factory/projects/${FP}/work-items?workItemId=w2`]);
    });
  });

  describe("when the card can't be read", () => {
    it('answers without the card, so a navigation waiting on it still opens the page', async () => {
      servePanel();
      server.use(http.get(`${API}/work-items`, () => HttpResponse.json({ error: 'down' }, { status: 500 })));
      const { queryClient } = setup();

      await expect(prefetchCardSessionPanel(queryClient, factory, { workItemId: 'w1' })).resolves.toBeUndefined();
    });
  });
});
