// @vitest-environment jsdom
import type {
  BoardCatalogResponse,
  InstalledBoardInfo,
  SessionActivityResponse,
  WireAuditPage,
  WorkItemActivityResponse,
  WorkItemStartersResponse,
} from '@mastra/client-js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { TEST_BASE_URL } from '../../../test/render';
import { useFactoryActivity } from '../use-factory-activity';
import type { WorkItemActivityDepth } from '../use-factory-activity';
import { useNewSessionStarters } from '../use-new-session-starters';

const FP = 'fp-1';
const API = `${TEST_BASE_URL}/web/factory/projects/${FP}`;
const DAY_MS = 24 * 60 * 60 * 1000;

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MastraReactProvider baseUrl={TEST_BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
  return { wrapper, queryClient };
}

type AuditEvent = WireAuditPage['events'][number];

function event(id: string, action: string, daysAgo: number): AuditEvent {
  return {
    id,
    actorId: 'u1',
    actorType: 'human',
    action,
    targets: [],
    metadata: {},
    occurredAt: new Date(Date.now() - daysAgo * DAY_MS).toISOString(),
  };
}

const idle: SessionActivityResponse = {
  runningSessionIds: [],
  parkedSessionIds: [],
  cardStatuses: {},
  sessionHeldCardIds: [],
  cards: { working: 0, waiting: 0 },
};

/**
 * A project's audit trail, newest first, served like the audit route: filtered by `actions`, in pages
 * of `pageSize`, each page's cursor naming the next one. Records every page asked for.
 */
function serveTrail(trail: AuditEvent[], pageSize: number) {
  const asked: URLSearchParams[] = [];
  server.use(
    http.get(`${API}/audit`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      asked.push(query);
      const actions = query.get('actions')?.split(',');
      const kept = trail.filter(entry => !actions || actions.includes(entry.action));
      const start = Number(query.get('before') ?? 0);
      const events = kept.slice(start, start + pageSize);
      const next = start + pageSize < kept.length ? { nextCursor: String(start + pageSize) } : {};
      return HttpResponse.json({ events, actors: {}, ...next } satisfies WireAuditPage);
    }),
  );
  return asked;
}

function serveCards(answer: (since: number) => Response | Promise<Response>) {
  server.use(
    http.get(`${API}/work-items/activity`, ({ request }) =>
      answer(Date.parse(new URL(request.url).searchParams.get('since') ?? '')),
    ),
    http.get(`${API}/session-activity`, () => HttpResponse.json(idle)),
  );
}

describe('useFactoryActivity', () => {
  describe('when the host has no session activity route', () => {
    it.each([
      { ran: 0, status: 'success' },
      { ran: null, status: 'error' },
    ])('keeps the card counts and reports $status without additional requests', async ({ ran, status }) => {
      const activity: WorkItemActivityResponse = {
        total: 4,
        createdAt: [],
        doneAt: [],
        buckets: [{ start: Date.now(), cameIn: 4, shipped: 0, ran }],
        supportsSessionActivity: false,
      };
      const pages = serveTrail([], 200);
      const live = vi.fn(() => HttpResponse.json(idle));
      serveCards(() => HttpResponse.json(activity));
      server.use(http.get(`${API}/session-activity`, live));
      const { wrapper, queryClient } = setup();

      const { result } = renderHook(() => useFactoryActivity(FP, 'week'), { wrapper });

      await waitFor(() => expect(result.current.runsStatus).toBe(status));
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(result.current.cardTimes.total).toBe(4);
      expect(result.current.runStarts.starts).toEqual([]);
      expect(pages).toHaveLength(0);
      expect(live).not.toHaveBeenCalled();
    });
  });

  describe('when the project ran more than one page of runs this week', () => {
    it('counts only run starts, and stops reading once it reaches the start of the week', async () => {
      const trail = [
        event('r1', 'factory.run.started', 0.1),
        event('c1', 'factory.work_item.created', 0.2),
        event('r2', 'factory.run.started', 1),
        event('e2', 'factory.run.ended', 1.1),
        event('r3', 'factory.run.started', 3),
        event('r4', 'factory.run.started', 8),
        event('r5', 'factory.run.started', 12),
        event('r6', 'factory.run.started', 20),
      ];
      const asked = serveTrail(trail, 2);
      serveCards(() => HttpResponse.json({ total: 4, createdAt: [], doneAt: [] }));
      const { wrapper } = setup();

      const { result } = renderHook(() => useFactoryActivity(FP, 'week'), { wrapper });

      await waitFor(() => expect(result.current.runsStatus).toBe('success'));
      const startOf = (id: string) => Date.parse(trail.find(entry => entry.id === id)!.occurredAt);
      expect(result.current.runStarts).toEqual({
        starts: ['r1', 'r2', 'r3', 'r4'].map(startOf),
        completeAfter: startOf('r4'),
      });
      // The page holding a run older than the week is the last one read: older runs cannot count this week.
      expect(asked).toHaveLength(2);
    });
  });

  describe('when the trail ends inside the month', () => {
    it('lists every run and calls the list whole', async () => {
      const trail = [event('r1', 'factory.run.started', 2), event('r2', 'factory.run.started', 25)];
      serveTrail(trail, 200);
      serveCards(() => HttpResponse.json({ total: 4, createdAt: [], doneAt: [] }));
      const { wrapper } = setup();

      const { result } = renderHook(() => useFactoryActivity(FP, 'month'), { wrapper });

      await waitFor(() => expect(result.current.runsStatus).toBe('success'));
      expect(result.current.runStarts.starts).toHaveLength(2);
      expect(result.current.runStarts.completeAfter).toBe(Number.NEGATIVE_INFINITY);
    });
  });

  describe('when the month is asked for after the week', () => {
    it('never reports the week as a complete month while the request is pending or after it fails', async () => {
      const week = {
        total: 1,
        createdAt: [],
        doneAt: [],
        supportsSessionActivity: false,
        buckets: [{ start: Date.now(), cameIn: 1, ran: 12, shipped: 0 }],
      };
      let failMonth!: () => void;
      const held = new Promise<void>(resolve => {
        failMonth = resolve;
      });
      serveCards(async since => {
        if (since > Date.now() - 10 * DAY_MS) return HttpResponse.json(week);
        await held;
        return new HttpResponse(null, { status: 500 });
      });
      const { wrapper } = setup();
      const { result, rerender } = renderHook(
        ({ depth }: { depth: WorkItemActivityDepth }) => useFactoryActivity(FP, depth),
        { wrapper, initialProps: { depth: 'week' } },
      );
      await waitFor(() => expect(result.current.runsStatus).toBe('success'));
      rerender({ depth: 'month' });
      expect(result.current.runsStatus).toBe('pending');
      expect(result.current.cardTimes.buckets).toBeUndefined();
      failMonth();
      await waitFor(() => expect(result.current.runsStatus).toBe('error'));
      expect(result.current.cardTimes.buckets).toBeUndefined();
      rerender({ depth: 'week' });
      expect(result.current.runsStatus).toBe('success');
    });

    it('keeps the band mounted without showing partial card counts while the month loads', async () => {
      const weekCard = new Date(Date.now() - DAY_MS).toISOString();
      const monthCard = new Date(Date.now() - 20 * DAY_MS).toISOString();
      let answerMonth!: () => void;
      const monthHeld = new Promise<void>(resolve => {
        answerMonth = resolve;
      });
      serveTrail([], 200);
      serveCards(async since => {
        if (since > Date.now() - 10 * DAY_MS) return HttpResponse.json({ total: 2, createdAt: [weekCard], doneAt: [] });
        await monthHeld;
        return HttpResponse.json({ total: 2, createdAt: [monthCard, weekCard], doneAt: [] });
      });
      const { wrapper } = setup();

      const { result, rerender } = renderHook(
        ({ depth }: { depth: WorkItemActivityDepth }) => useFactoryActivity(FP, depth),
        { wrapper, initialProps: { depth: 'week' } },
      );
      await waitFor(() => expect(result.current.cardTimes.createdAt).toEqual([weekCard]));

      rerender({ depth: 'month' });
      expect(result.current.cardTimes.total).toBe(2);
      expect(result.current.cardTimes.createdAt).toEqual([]);
      expect(result.current.periodStatus).toBe('pending');

      answerMonth();
      await waitFor(() => expect(result.current.cardTimes.createdAt).toEqual([monthCard, weekCard]));
    });
  });

  describe('when sessions are running', () => {
    it('counts the cards working and the cards waiting on a person', async () => {
      serveTrail([], 200);
      serveCards(() => HttpResponse.json({ total: 4, createdAt: [], doneAt: [] }));
      server.use(
        http.get(`${API}/session-activity`, () => HttpResponse.json({ ...idle, cards: { working: 2, waiting: 1 } })),
      );
      const { wrapper } = setup();

      const { result } = renderHook(() => useFactoryActivity(FP, 'week'), { wrapper });

      await waitFor(() => expect(result.current.live).toEqual({ working: 2, waiting: 1 }));
    });
  });

  describe('when the server is too old to count cards', () => {
    it('holds no cards, so the band stays hidden', async () => {
      const pages = serveTrail([], 200);
      serveCards(() => HttpResponse.json({ error: 'Not found' }, { status: 404 }));
      const { wrapper, queryClient } = setup();

      const { result } = renderHook(() => useFactoryActivity(FP, 'week'), { wrapper });

      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(pages).toHaveLength(0);
      expect(result.current.cardTimes).toEqual({ total: 0, createdAt: [], doneAt: [] });
    });
  });
});

const workBoard: InstalledBoardInfo = {
  id: 'work',
  name: 'Work',
  title: 'Work',
  initialPhase: 'backlog',
  phases: [{ id: 'backlog', name: 'Backlog', title: 'Backlog', kind: 'resting', nextPhases: [], transitions: [] }],
};

const starterCounts: WorkItemStartersResponse = {
  failed: 1,
  changesRequested: 0,
  review: { count: 2, oldestOpenedAt: '2026-12-01T00:00:00.000Z' },
  undecided: 0,
  untriaged: 3,
  unplannedBugs: 1,
  sweep: { area: 'Auth', count: 3 },
  stale: 0,
};

function serveStarters(boards: InstalledBoardInfo[], answer: () => Response) {
  server.use(
    http.get(`${API}/boards`, () => HttpResponse.json({ boards, problems: [] } satisfies BoardCatalogResponse)),
    http.get(`${API}/work-items/starters`, answer),
  );
}

describe('useNewSessionStarters', () => {
  describe('when the default board and its counts are read', () => {
    it('gives the board, what it counts, and when', async () => {
      serveStarters([{ ...workBoard, id: 'bugs', title: 'Bugs' }, workBoard], () => HttpResponse.json(starterCounts));
      const { wrapper } = setup();

      const { result } = renderHook(() => useNewSessionStarters(FP), { wrapper });

      await waitFor(() => expect(result.current).toBeDefined());
      expect(result.current).toMatchObject({ board: { id: 'work', title: 'Work' }, counts: starterCounts });
      expect(result.current?.countedAt).toBeGreaterThan(0);
    });
  });

  describe('when the project has no default board', () => {
    it('gives nothing to start from', async () => {
      const counted = vi.fn<() => void>();
      serveStarters([{ ...workBoard, id: 'bugs', title: 'Bugs' }], () => {
        counted();
        return HttpResponse.json(starterCounts);
      });
      const { wrapper } = setup();

      const { result } = renderHook(() => useNewSessionStarters(FP), { wrapper });

      await waitFor(() => expect(counted).toHaveBeenCalled());
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(result.current).toBeUndefined();
    });
  });

  describe('when the server is too old to count starters', () => {
    it('gives nothing to start from', async () => {
      const counted = vi.fn<() => void>();
      serveStarters([workBoard], () => {
        counted();
        return HttpResponse.json({ error: 'Not found' }, { status: 404 });
      });
      const { wrapper } = setup();

      const { result } = renderHook(() => useNewSessionStarters(FP), { wrapper });

      await waitFor(() => expect(counted).toHaveBeenCalled());
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(result.current).toBeUndefined();
    });
  });
});
