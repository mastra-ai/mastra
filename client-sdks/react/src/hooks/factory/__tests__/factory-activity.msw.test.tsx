// @vitest-environment jsdom
import type { SessionActivityResponse, WireAuditPage, WorkItemActivityResponse } from '@mastra/client-js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { TEST_BASE_URL } from '../../../test/render';
import { useFactoryActivity } from '../use-factory-activity';

const FP = 'fp-1';
const API = `${TEST_BASE_URL}/web/factory/projects/${FP}`;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const cardTimes: WorkItemActivityResponse = {
  total: 3,
  createdAt: [new Date(Date.now() - HOUR_MS).toISOString()],
  doneAt: [],
};

function runStarted(id: string, occurredAt: number): WireAuditPage['events'][number] {
  return {
    id,
    actorId: 'factory',
    actorType: 'system',
    action: 'factory.run.started',
    targets: [],
    metadata: {},
    occurredAt: new Date(occurredAt).toISOString(),
  };
}

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MastraReactProvider baseUrl={TEST_BASE_URL}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </MastraReactProvider>
  );
  return { wrapper };
}

const sessionActivity: SessionActivityResponse = {
  runningSessionIds: [],
  parkedSessionIds: [],
  cardStatuses: {},
  sessionHeldCardIds: [],
  cards: { working: 2, waiting: 1 },
};

describe('useFactoryActivity', () => {
  describe('when the run starts span more than one audit page', () => {
    it('reads only run starts, page by page, until a page reaches past the week', async () => {
      const now = Date.now();
      const asked: URLSearchParams[] = [];
      server.use(
        http.get(`${API}/work-items/activity`, () => HttpResponse.json(cardTimes)),
        http.get(`${API}/session-activity`, () => HttpResponse.json(sessionActivity)),
        http.get(`${API}/audit`, ({ request }) => {
          const query = new URL(request.url).searchParams;
          asked.push(query);
          const page: WireAuditPage = query.get('before')
            ? { events: [runStarted('r2', now - 8 * DAY_MS)], actors: {}, nextCursor: 'c2' }
            : { events: [runStarted('r1', now - HOUR_MS)], actors: {}, nextCursor: 'c1' };
          return HttpResponse.json(page);
        }),
      );

      const { result } = renderHook(() => useFactoryActivity(FP, 'week'), setup());

      await waitFor(() => expect(result.current.runsStatus).toBe('success'));
      expect(asked.map(query => query.get('actions'))).toEqual(['factory.run.started', 'factory.run.started']);
      expect(asked.map(query => query.get('before'))).toEqual([null, 'c1']);
      expect(result.current.runStarts).toEqual({
        starts: [now - HOUR_MS, now - 8 * DAY_MS],
        completeAfter: now - 8 * DAY_MS,
      });
      await waitFor(() => expect(result.current.cardTimes).toEqual(cardTimes));
      await waitFor(() => expect(result.current.live).toEqual({ working: 2, waiting: 1 }));
    });
  });

  describe('when the host serves no session activity', () => {
    it('leaves the live counts unset', async () => {
      server.use(
        http.get(`${API}/work-items/activity`, () => HttpResponse.json(cardTimes)),
        http.get(`${API}/session-activity`, () => HttpResponse.json({ error: 'not found' }, { status: 404 })),
        http.get(`${API}/audit`, () => HttpResponse.json({ events: [], actors: {} } satisfies WireAuditPage)),
      );

      const { result } = renderHook(() => useFactoryActivity(FP, 'week'), setup());

      await waitFor(() => expect(result.current.cardTimes).toEqual(cardTimes));
      await waitFor(() => expect(result.current.runsStatus).toBe('success'));
      expect(result.current.runStarts).toEqual({ starts: [], completeAfter: Number.NEGATIVE_INFINITY });
      expect(result.current.live).toBeUndefined();
    });
  });
});
