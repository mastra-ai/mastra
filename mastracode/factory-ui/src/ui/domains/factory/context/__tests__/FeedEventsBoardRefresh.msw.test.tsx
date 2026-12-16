// @vitest-environment jsdom
import { useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { act, waitFor } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { answerBoardPhases, versionedCard } from '../../../../../../e2e/ui/board-reads';
import { pushableFeedStream } from '../../../../../../e2e/ui/feed-stream';
import { server } from '../../../../../../e2e/ui/msw-server';
import {
  renderHookWithProviders,
  TEST_API,
  TEST_BASE_URL,
  waitForMutationsIdle,
} from '../../../../../../e2e/ui/render';
import { queryKeys } from '../../../../../api/keys';
import type { SessionActivity, SessionRowsRequest, SessionRowsResponse } from '../../../../../api/types';
import {
  useFactoryDecisionStatus,
  useBoardPhasesQuery,
  useSessionCardsQuery,
  useSessionWorkItemsQuery,
  useTransitionWorkItemMutation,
  workItemActivityQueryOptions,
  workItemStartersQueryOptions,
  useSessionActivityQuery,
  FeedEventsProvider,
} from '@mastra/react/hooks/factory';
import { useSessionRowsQuery } from '../../../../../hooks/useSessionRows';
import { createQueryClient } from '../../../../../query-client';

const PROJECT_ID = 'project-1';
const BOARD_URL = `${TEST_BASE_URL}/web/factory/projects/${PROJECT_ID}/work-items`;
const DECISIONS_URL = `${TEST_BASE_URL}/web/factory/projects/${PROJECT_ID}/decisions`;
const SESSION_ROWS_URL = `${TEST_BASE_URL}/web/factory/projects/${PROJECT_ID}/session-rows`;
const SESSION_ACTIVITY_URL = `${TEST_BASE_URL}/web/factory/projects/${PROJECT_ID}/session-activity`;
const SIDEBAR_VIEW: SessionRowsRequest = {
  sort: 'activity',
  groupBy: 'none',
  owner: 'all',
  children: false,
  pin: [],
  windows: {},
};
const NO_SESSION_ROWS: SessionRowsResponse = {
  total: 0,
  matching: 0,
  groups: [],
  boards: [],
  owners: [],
};
const NO_SESSION_ACTIVITY: SessionActivity = {
  runningSessionIds: [],
  parkedSessionIds: [],
  cardStatuses: {},
  sessionHeldCardIds: [],
  cards: { working: 0, waiting: 0 },
};
const PHASES_URL = `${TEST_BASE_URL}/web/factory/projects/${PROJECT_ID}/boards/:boardKey/phases`;
const FEED_URL = `${TEST_BASE_URL}/web/factory/projects/${PROJECT_ID}/feed-events`;
const WITHIN_A_SECOND_MS = 900;
const PAST_ONE_REFRESH_GAP_MS = 6_000;
const PAST_ONE_FALLBACK_POLL_MS = 7_000;
const PAST_ONE_STREAM_RETRY_MS = 3_100;
const BOARD_READ_SLOWER_THAN_THE_REFRESH_GAP_MS = 8_000;
const SERVER_PING_EVERY_MS = 25_000;
const FIVE_MINUTES_OF_SERVER_PINGS = 12;
const PAST_THE_SILENCE_A_LIVE_STREAM_ALLOWS_MS = 61_000;

function card(title: string, stage = 'intake') {
  return {
    id: 'item-1',
    orgId: 'org-1',
    factoryProjectId: PROJECT_ID,
    title,
    stages: [stage],
    stageHistory: [],
    sessions: {},
    metadata: {},
    revision: 1,
    createdAt: '2030-01-01T00:00:00.000Z',
    updatedAt: '2030-01-01T00:00:00.000Z',
  };
}

function boardSnapshot(title: string, stage?: string) {
  return { workItems: [card(title, stage)] };
}

function inner({ children }: { children: React.ReactNode }) {
  return <FeedEventsProvider factoryProjectId={PROJECT_ID}>{children}</FeedEventsProvider>;
}

function watchBoard() {
  const cards = useSessionCardsQuery(PROJECT_ID);
  return {
    cards: { isSuccess: cards.isSuccess, data: cards.data?.workItems },
    decisions: useFactoryDecisionStatus(PROJECT_ID, ['pending', 'leased']),
    sessionRows: useSessionRowsQuery(PROJECT_ID, SIDEBAR_VIEW).shown,
    sessionActivity: useSessionActivityQuery(PROJECT_ID).data,
    move: useTransitionWorkItemMutation(PROJECT_ID),
  };
}

interface BoardRequests {
  cards: number;
  decisions: number;
  sessionRows: number;
  sessionActivity: number;
}

function moreRefreshes(requests: BoardRequests, count: number) {
  return {
    cards: requests.cards + count,
    decisions: requests.decisions + count,
    sessionRows: requests.sessionRows + count,
    sessionActivity: requests.sessionActivity + count,
  };
}

function oneMoreRefresh(requests: BoardRequests) {
  return moreRefreshes(requests, 1);
}

/** A card move the server holds until the test settles it; the board only reads `review` once it has. */
function heldCardMove(board: { stage: string }) {
  let settle = () => {};
  const settled = new Promise<void>(resolve => {
    settle = resolve;
  });
  server.use(
    http.post(`${BOARD_URL}/item-1/transition`, async () => {
      await settled;
      board.stage = 'review';
      return HttpResponse.json({
        result: {
          status: 'accepted',
          transitionId: 'transition-1',
          itemId: 'item-1',
          revision: 2,
          stage: 'review',
          decisions: [],
        },
      });
    }),
  );
  return settle;
}

function boardEndpoints() {
  const requests: BoardRequests = { cards: 0, decisions: 0, sessionRows: 0, sessionActivity: 0 };
  const board = { title: 'Fix login', stage: 'intake', readMs: 0 };
  server.use(
    http.get(BOARD_URL, async () => {
      requests.cards += 1;
      const snapshot = boardSnapshot(board.title, board.stage);
      if (board.readMs) await delay(board.readMs);
      return HttpResponse.json(snapshot);
    }),
    http.get(DECISIONS_URL, () => {
      requests.decisions += 1;
      return HttpResponse.json({ decisions: [] });
    }),
    http.get(SESSION_ROWS_URL, () => {
      requests.sessionRows += 1;
      return HttpResponse.json(NO_SESSION_ROWS);
    }),
    http.get(SESSION_ACTIVITY_URL, () => {
      requests.sessionActivity += 1;
      return HttpResponse.json(NO_SESSION_ACTIVITY);
    }),
  );
  return { requests, board };
}

async function advance(client: QueryClient, ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  await waitFor(() => expect(client.isFetching()).toBe(0));
}

type FeedStream = ReturnType<typeof pushableFeedStream>;

async function renderConnectedBoard(stream: FeedStream, client?: QueryClient) {
  const rendered = renderHookWithProviders(watchBoard, { inner, client });
  await waitFor(() => expect(stream.open).toBe(true));
  await waitFor(() => expect(rendered.result.current.cards.isSuccess).toBe(true));
  return rendered;
}

async function renderQuietBoard(stream: FeedStream) {
  const rendered = await renderConnectedBoard(stream);
  await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);
  await waitForMutationsIdle(rendered.client);
  return rendered;
}

describe('FeedEventsProvider, on the board', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refreshes cards, decisions, session rows and session activity within a second of a lone frame', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    const { requests } = boardEndpoints();
    const rendered = await renderQuietBoard(stream);
    const before = { ...requests };

    stream.push();
    await advance(rendered.client, WITHIN_A_SECOND_MS);

    await waitFor(() => expect(requests).toEqual(oneMoreRefresh(before)));
    await waitForMutationsIdle(rendered.client);
  });

  it('lists a card that landed on the board in the phase the board shows, within a second of a frame', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    const project = {
      workItems: [card('Fix login')],
      boards: [{ id: 'work', phases: [{ id: 'intake' }] }],
      userId: 'user-1',
    };
    let listings = 0;
    server.use(
      stream.handler,
      http.get(PHASES_URL, ({ request, params }) => {
        listings += 1;
        return answerBoardPhases(request, project, String(params.boardKey));
      }),
      http.get(BOARD_URL, ({ request }) => {
        const ids = new URL(request.url).searchParams.getAll('workItemId');
        return HttpResponse.json({
          workItems: project.workItems.filter(listed => ids.includes(listed.id)).map(versionedCard),
        });
      }),
    );
    const rendered = renderHookWithProviders(
      () => useBoardPhasesQuery(PROJECT_ID, { board: 'work', sort: 'created-newest', q: '', filters: {}, windows: {} }),
      { inner },
    );
    const titlesInIntake = () => {
      const snapshot = rendered.result.current.data;
      return snapshot?.phases[0]?.ids.map(id => snapshot.workItems.find(held => held.id === id)?.title);
    };
    await waitFor(() => expect(stream.open).toBe(true));
    await waitFor(() => expect(titlesInIntake()).toEqual(['Fix login']));
    await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);
    const before = listings;

    project.workItems = [
      ...project.workItems,
      { ...card('Fix logout'), id: 'item-2', createdAt: '2030-01-02T00:00:00.000Z' },
    ];
    stream.push();
    await advance(rendered.client, WITHIN_A_SECOND_MS);

    await waitFor(() => expect(titlesInIntake()).toEqual(['Fix logout', 'Fix login']));
    expect(listings).toBe(before + 1);
  });

  it('folds a burst of frames into one refresh', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    const { requests } = boardEndpoints();
    const rendered = await renderQuietBoard(stream);
    const before = { ...requests };

    for (let frame = 0; frame < 5; frame += 1) stream.push();
    await advance(rendered.client, WITHIN_A_SECOND_MS);

    await waitFor(() => expect(requests).toEqual(oneMoreRefresh(before)));
    await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);
    expect(requests).toEqual(oneMoreRefresh(before));
    await waitForMutationsIdle(rendered.client);
  });

  it('refreshes a busy board no more often than it polls without a stream, however fast frames arrive', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    const { requests } = boardEndpoints();
    const rendered = await renderQuietBoard(stream);
    const before = { ...requests };

    for (let frame = 0; frame < 32; frame += 1) {
      stream.push();
      await act(() => vi.advanceTimersByTimeAsync(250));
    }
    await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);

    expect(requests).toEqual(moreRefreshes(before, 3));
    await waitForMutationsIdle(rendered.client);
  });

  it('still lands a card change while frames keep arriving and the board reads slower than it refreshes', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    const { board } = boardEndpoints();
    const rendered = await renderQuietBoard(stream);
    board.title = 'Fix logout';
    board.readMs = BOARD_READ_SLOWER_THAN_THE_REFRESH_GAP_MS;

    for (let frame = 0; frame < 20; frame += 1) {
      stream.push();
      await act(() => vi.advanceTimersByTimeAsync(1_000));
    }

    await waitFor(() => expect(rendered.result.current.cards.data?.[0]?.title).toBe('Fix logout'));
    board.readMs = 0;
    await advance(rendered.client, BOARD_READ_SLOWER_THAN_THE_REFRESH_GAP_MS + PAST_ONE_REFRESH_GAP_MS);
    await waitForMutationsIdle(rendered.client);
  });

  it('reads nothing but the safety re-read on a board idle for minutes, then polls once the stream drops', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    const { requests } = boardEndpoints();
    const rendered = await renderQuietBoard(stream);
    const connected = { ...requests };

    for (let ping = 0; ping < FIVE_MINUTES_OF_SERVER_PINGS; ping += 1) {
      stream.ping();
      await advance(rendered.client, SERVER_PING_EVERY_MS);
    }
    const safetyRereads = requests.sessionActivity - connected.sessionActivity;
    expect(safetyRereads).toBeLessThanOrEqual(5);
    expect(requests).toEqual(moreRefreshes(connected, safetyRereads));

    server.use(http.get(FEED_URL, () => new HttpResponse(null, { status: 503 })));
    stream.close();
    await waitFor(() => expect(stream.open).toBe(false));
    const dropped = { ...requests };

    await advance(rendered.client, PAST_ONE_FALLBACK_POLL_MS);
    await waitFor(() => {
      expect(requests.cards).toBeGreaterThan(dropped.cards);
      expect(requests.decisions).toBeGreaterThan(dropped.decisions);
      expect(requests.sessionRows).toBeGreaterThan(dropped.sessionRows);
      expect(requests.sessionActivity).toBeGreaterThan(dropped.sessionActivity);
    });
  });

  it('shows what changed while the stream was down as soon as it is back, ahead of any poll', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    const { board } = boardEndpoints();
    const rendered = await renderQuietBoard(stream);

    stream.close();
    await waitFor(() => expect(stream.open).toBe(false));
    board.title = 'Fix logout';
    await advance(rendered.client, PAST_ONE_STREAM_RETRY_MS);
    await waitFor(() => expect(stream.open).toBe(true));
    await advance(rendered.client, WITHIN_A_SECOND_MS);

    await waitFor(() => expect(rendered.result.current.cards.data?.[0]?.title).toBe('Fix logout'));
    await waitForMutationsIdle(rendered.client);
  });

  it('re-reads a board the page still held from before its stream opened', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    const { requests, board } = boardEndpoints();
    const client = createQueryClient();
    client.setQueryData(queryKeys.workItemsWithSessions(PROJECT_ID), boardSnapshot('Fix login'));
    board.title = 'Fix logout';

    const rendered = await renderConnectedBoard(stream, client);
    await advance(rendered.client, WITHIN_A_SECOND_MS);

    await waitFor(() => expect(rendered.result.current.cards.data?.[0]?.title).toBe('Fix logout'));
    expect(requests.cards).toBe(1);
    await waitForMutationsIdle(rendered.client);
  });

  it('keeps a card in the column it is moving to when a frame lands before the move settles', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    const { requests, board } = boardEndpoints();
    const settleMove = heldCardMove(board);
    const rendered = await renderQuietBoard(stream);
    const shownStages = () => rendered.result.current.cards.data?.[0]?.stages;
    const [item] = rendered.result.current.cards.data ?? [];
    if (!item) throw new Error('the board never loaded its card');

    act(() => rendered.result.current.move.mutate({ item, board: 'review', stage: 'review' }));
    await waitFor(() => expect(shownStages()).toEqual(['review']));
    const moving = { ...requests };
    stream.push();
    await advance(rendered.client, WITHIN_A_SECOND_MS);
    expect(shownStages()).toEqual(['review']);

    settleMove();
    await waitFor(() => expect(rendered.result.current.move.isSuccess).toBe(true));
    await advance(rendered.client, WITHIN_A_SECOND_MS);
    await waitFor(() => expect(requests.sessionActivity).toBeGreaterThan(moving.sessionActivity));
    expect(shownStages()).toEqual(['review']);
    await waitForMutationsIdle(rendered.client);
  });

  describe('a move the server takes on and answers later', () => {
    const PAST_THE_WAIT_FOR_AN_ANSWER_MS = 151_000;

    /** The server answers the move `202`; the card reads `review` once `board.stage` says so. */
    async function submitMove(stream: FeedStream) {
      server.use(stream.handler);
      const { requests, board } = boardEndpoints();
      server.use(
        http.post(`${BOARD_URL}/item-1/transition`, () => HttpResponse.json({ inputId: 'input-1' }, { status: 202 })),
      );
      const rendered = await renderQuietBoard(stream);
      const [item] = rendered.result.current.cards.data ?? [];
      if (!item) throw new Error('the board never loaded its card');
      act(() => rendered.result.current.move.mutate({ item, board: 'review', stage: 'review' }));
      const shownStages = () => rendered.result.current.cards.data?.[0]?.stages;
      await waitFor(() => expect(shownStages()).toEqual(['review']));
      // The 202 is answered and frames keep coming: the move is still pending, the card where it was dragged.
      stream.push();
      await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);
      expect(rendered.result.current.move.isPending).toBe(true);
      expect(shownStages()).toEqual(['review']);
      return { rendered, requests, board, shownStages };
    }

    it('stays pending until the feed says it landed, then reads the card the server holds', async () => {
      const stream = pushableFeedStream(PROJECT_ID);
      const { rendered, requests, board, shownStages } = await submitMove(stream);
      const moving = { ...requests };

      board.stage = 'review';
      stream.move({ inputId: 'input-1', status: 'accepted' });
      await waitFor(() => expect(rendered.result.current.move.data).toEqual({ status: 'landed', inputId: 'input-1' }));
      await waitForMutationsIdle(rendered.client);
      expect(requests.cards).toBeGreaterThan(moving.cards);
      expect(shownStages()).toEqual(['review']);
    });

    it('settles from an answer the feed carried before the 202 arrived', async () => {
      const stream = pushableFeedStream(PROJECT_ID);
      server.use(stream.handler);
      const { requests, board } = boardEndpoints();
      let answer = () => {};
      const answered = new Promise<void>(resolve => {
        answer = resolve;
      });
      server.use(
        http.post(`${BOARD_URL}/item-1/transition`, async () => {
          // The move settled before the route's answer got back: its frame comes first.
          board.stage = 'review';
          stream.move({ inputId: 'input-1', status: 'accepted' });
          stream.push();
          await answered;
          return HttpResponse.json({ inputId: 'input-1' }, { status: 202 });
        }),
      );
      const rendered = await renderQuietBoard(stream);
      const [item] = rendered.result.current.cards.data ?? [];
      if (!item) throw new Error('the board never loaded its card');
      const before = { ...requests };
      act(() => rendered.result.current.move.mutate({ item, board: 'review', stage: 'review' }));
      // The frame after the answer was read, so the answer was too, with nobody waiting for it yet.
      await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);
      await waitFor(() => expect(requests.decisions).toBeGreaterThan(before.decisions));
      expect(rendered.result.current.move.isPending).toBe(true);

      answer();
      await waitFor(() => expect(rendered.result.current.move.data).toEqual({ status: 'landed', inputId: 'input-1' }));
      await waitForMutationsIdle(rendered.client);
      expect(rendered.result.current.cards.data?.[0]?.stages).toEqual(['review']);
    });

    it('stops waiting at once when the stream dropped and came back before the 202 arrived', async () => {
      const stream = pushableFeedStream(PROJECT_ID);
      server.use(stream.handler);
      const { board } = boardEndpoints();
      let answer = () => {};
      const answered = new Promise<void>(resolve => {
        answer = resolve;
      });
      server.use(
        http.post(`${BOARD_URL}/item-1/transition`, async () => {
          await answered;
          return HttpResponse.json({ inputId: 'input-1' }, { status: 202 });
        }),
      );
      const rendered = await renderQuietBoard(stream);
      const [item] = rendered.result.current.cards.data ?? [];
      if (!item) throw new Error('the board never loaded its card');
      act(() => rendered.result.current.move.mutate({ item, board: 'review', stage: 'review' }));
      await waitFor(() => expect(rendered.result.current.cards.data?.[0]?.stages).toEqual(['review']));

      // The move landed while the stream was down: its frame went by with nobody to read it.
      board.stage = 'review';
      const opened = stream.opens;
      stream.close();
      await act(() => vi.advanceTimersByTimeAsync(PAST_ONE_STREAM_RETRY_MS));
      await waitFor(() => expect(stream.opens).toBeGreaterThan(opened));
      expect(rendered.result.current.move.isPending).toBe(true);

      answer();
      await waitFor(() =>
        expect(rendered.result.current.move.data).toEqual({ status: 'unanswered', inputId: 'input-1' }),
      );
      await waitForMutationsIdle(rendered.client);
      expect(rendered.result.current.cards.data?.[0]?.stages).toEqual(['review']);
    });

    it('puts the card back when the feed says it was refused', async () => {
      const stream = pushableFeedStream(PROJECT_ID);
      const { rendered, shownStages } = await submitMove(stream);

      stream.move({ inputId: 'input-1', status: 'rejected', code: 'card_busy', reason: 'The card is busy.' });
      await waitFor(() => expect(rendered.result.current.move.data).toMatchObject({ status: 'rejected' }));
      await waitForMutationsIdle(rendered.client);
      expect(rendered.result.current.move.data).toEqual({
        inputId: 'input-1',
        status: 'rejected',
        code: 'card_busy',
        reason: 'The card is busy.',
      });
      expect(shownStages()).toEqual(['intake']);
    });

    it('stops waiting when no answer comes, and shows where the server holds the card', async () => {
      const stream = pushableFeedStream(PROJECT_ID);
      const { rendered, requests, shownStages } = await submitMove(stream);
      const moving = { ...requests };

      // Whoever took the move on never answers. The stream stays alive, as a live server keeps it.
      for (let waited = 0; waited < PAST_THE_WAIT_FOR_AN_ANSWER_MS; waited += SERVER_PING_EVERY_MS) {
        stream.ping();
        await act(() => vi.advanceTimersByTimeAsync(SERVER_PING_EVERY_MS));
      }
      await waitFor(() =>
        expect(rendered.result.current.move.data).toEqual({ status: 'unanswered', inputId: 'input-1' }),
      );
      await waitForMutationsIdle(rendered.client);
      expect(requests.cards).toBeGreaterThan(moving.cards);
      expect(shownStages()).toEqual(['intake']);
    });

    it('stops waiting when the stream dropped and came back, since the answer may have gone by', async () => {
      const stream = pushableFeedStream(PROJECT_ID);
      const { rendered, board, shownStages } = await submitMove(stream);

      board.stage = 'review';
      stream.close();
      await act(() => vi.advanceTimersByTimeAsync(PAST_ONE_STREAM_RETRY_MS));
      await waitFor(() => expect(stream.open).toBe(true));
      await waitFor(() =>
        expect(rendered.result.current.move.data).toEqual({ status: 'unanswered', inputId: 'input-1' }),
      );
      await waitForMutationsIdle(rendered.client);
      expect(shownStages()).toEqual(['review']);
    });
  });

  it('keeps a card in the column it is moving to when a poll comes round before the move settles', async () => {
    server.use(http.get(FEED_URL, () => new HttpResponse(null, { status: 404 })));
    const { board } = boardEndpoints();
    const settleMove = heldCardMove(board);
    const rendered = renderHookWithProviders(watchBoard, { inner });
    await waitFor(() => expect(rendered.result.current.cards.isSuccess).toBe(true));
    const shownStages = () => rendered.result.current.cards.data?.[0]?.stages;
    const [item] = rendered.result.current.cards.data ?? [];
    if (!item) throw new Error('the board never loaded its card');

    act(() => rendered.result.current.move.mutate({ item, board: 'review', stage: 'review' }));
    await waitFor(() => expect(shownStages()).toEqual(['review']));
    await advance(rendered.client, PAST_ONE_FALLBACK_POLL_MS);
    expect(shownStages()).toEqual(['review']);

    settleMove();
    await waitFor(() => expect(rendered.result.current.move.isSuccess).toBe(true));
    await advance(rendered.client, PAST_ONE_FALLBACK_POLL_MS);
    expect(shownStages()).toEqual(['review']);
    await waitForMutationsIdle(rendered.client);
  });

  it('keeps reading decisions while a card move hangs, and leaves the card where it is going', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    const { requests, board } = boardEndpoints();
    const settleMove = heldCardMove(board);
    const rendered = await renderQuietBoard(stream);
    const shownStages = () => rendered.result.current.cards.data?.[0]?.stages;
    const [item] = rendered.result.current.cards.data ?? [];
    if (!item) throw new Error('the board never loaded its card');

    act(() => rendered.result.current.move.mutate({ item, board: 'review', stage: 'review' }));
    await waitFor(() => expect(shownStages()).toEqual(['review']));
    const moving = { ...requests };
    for (let frame = 0; frame < 3; frame += 1) {
      stream.push();
      await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);
    }

    expect(requests).toEqual({ ...moreRefreshes(moving, 3), cards: moving.cards });
    expect(shownStages()).toEqual(['review']);
    settleMove();
    await waitForMutationsIdle(rendered.client);
  });

  it('keeps reading decisions while a card read hangs, then reads the cards once more when it ends', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    const { requests } = boardEndpoints();
    const rendered = await renderQuietBoard(stream);
    let releaseCards = () => {};
    const cardsHeld = new Promise<void>(resolve => {
      releaseCards = resolve;
    });
    server.use(
      http.get(BOARD_URL, async () => {
        requests.cards += 1;
        await cardsHeld;
        return HttpResponse.json(boardSnapshot('Fix login'));
      }),
    );
    const before = { ...requests };

    for (let frame = 0; frame < 3; frame += 1) {
      stream.push();
      await act(() => vi.advanceTimersByTimeAsync(PAST_ONE_REFRESH_GAP_MS));
    }

    await waitFor(() => expect(requests.decisions).toBe(before.decisions + 3));
    // The held read is never cancelled for a newer one; one more waits behind it.
    expect(requests.cards).toBe(before.cards + 1);
    releaseCards();
    await waitFor(() => expect(requests.cards).toBe(before.cards + 2));
    await waitForMutationsIdle(rendered.client);
  });

  it('reopens a stream that has gone silent, the way a dead server leaves it', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    boardEndpoints();
    const rendered = await renderQuietBoard(stream);

    await advance(rendered.client, PAST_THE_SILENCE_A_LIVE_STREAM_ALLOWS_MS);
    await advance(rendered.client, PAST_ONE_STREAM_RETRY_MS);

    await waitFor(() => expect(stream.opens).toBe(2));
    await waitFor(() => expect(stream.open).toBe(true));
    await waitForMutationsIdle(rendered.client);
  });

  it('keeps a quiet stream open as long as the server keeps pinging it', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    server.use(stream.handler);
    boardEndpoints();
    const rendered = await renderQuietBoard(stream);

    for (let ping = 0; ping < 4; ping += 1) {
      stream.ping();
      await advance(rendered.client, SERVER_PING_EVERY_MS);
    }

    expect(stream.opens).toBe(1);
    expect(stream.open).toBe(true);
    await waitForMutationsIdle(rendered.client);
  });
});

describe('FeedEventsProvider, on a session page', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a session’s card current, change after change, while the board read hangs', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    const shown = { title: 'Fix login' };
    let releaseBoard = () => {};
    const boardHeld = new Promise<void>(resolve => {
      releaseBoard = resolve;
    });
    server.use(
      stream.handler,
      http.get(BOARD_URL, async ({ request }) => {
        const snapshot = boardSnapshot(shown.title);
        if (!new URL(request.url).searchParams.has('sessionId')) await boardHeld;
        return HttpResponse.json(snapshot);
      }),
    );
    // The sidebar reads every card holding a session; the header reads the session's cards.
    const rendered = renderHookWithProviders(
      () => ({
        board: useSessionCardsQuery(PROJECT_ID),
        session: useSessionWorkItemsQuery(PROJECT_ID, 'session-1'),
      }),
      { inner },
    );
    await waitFor(() => expect(stream.open).toBe(true));
    const sessionCardTitle = () => rendered.result.current.session.data?.[0]?.title;
    await waitFor(() => expect(sessionCardTitle()).toBe('Fix login'));

    for (const title of ['Fix logout', 'Fix signup']) {
      shown.title = title;
      stream.push();
      await act(() => vi.advanceTimersByTimeAsync(PAST_ONE_REFRESH_GAP_MS));
      await waitFor(() => expect(sessionCardTitle()).toBe(title));
    }

    releaseBoard();
    await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);
    await waitForMutationsIdle(rendered.client);
  });
});

describe('FeedEventsProvider, on a draft page', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refreshes starters on board changes and the activity once per visible minute', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    const board = { untriaged: 1, cards: 1 };
    const activityRead = vi.fn(() => HttpResponse.json({ total: board.cards, createdAt: [], doneAt: [] }));
    server.use(
      stream.handler,
      http.get(`${BOARD_URL}/starters`, () =>
        HttpResponse.json({
          failed: 0,
          changesRequested: 0,
          review: { count: 0 },
          undecided: 0,
          untriaged: board.untriaged,
          unplannedBugs: 0,
          stale: 0,
        }),
      ),
      http.get(`${BOARD_URL}/activity`, activityRead),
    );
    const rendered = renderHookWithProviders(
      () => ({
        starters: useQuery(workItemStartersQueryOptions(TEST_API.mastra.getFactory(PROJECT_ID))),
        activity: useQuery(workItemActivityQueryOptions(TEST_API.mastra.getFactory(PROJECT_ID), 'week')),
      }),
      { inner },
    );
    await waitFor(() => expect(stream.open).toBe(true));
    const shown = () => ({
      untriaged: rendered.result.current.starters.data?.untriaged,
      cards: rendered.result.current.activity.data?.total,
    });
    await waitFor(() => expect(shown()).toEqual({ untriaged: 1, cards: 1 }));
    await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);

    board.untriaged = 2;
    board.cards = 2;
    stream.push();
    await advance(rendered.client, WITHIN_A_SECOND_MS);

    await waitFor(() => expect(shown()).toEqual({ untriaged: 2, cards: 1 }));
    expect(activityRead).toHaveBeenCalledTimes(1);
    await advance(rendered.client, 60_000);
    await waitFor(() => expect(shown()).toEqual({ untriaged: 2, cards: 2 }));
    expect(activityRead).toHaveBeenCalledTimes(2);
    await waitForMutationsIdle(rendered.client);
  });

  it('stops asking a server too old to count starters or activity, while frames keep refreshing the rest', async () => {
    const stream = pushableFeedStream(PROJECT_ID);
    const { requests } = boardEndpoints();
    const counted = { starters: 0, activity: 0 };
    server.use(
      stream.handler,
      http.get(`${BOARD_URL}/starters`, () => {
        counted.starters += 1;
        return HttpResponse.json({ error: 'not_found' }, { status: 404 });
      }),
      http.get(`${BOARD_URL}/activity`, () => {
        counted.activity += 1;
        return HttpResponse.json({ error: 'not_found' }, { status: 404 });
      }),
    );
    const rendered = renderHookWithProviders(
      () => ({
        starters: useQuery(workItemStartersQueryOptions(TEST_API.mastra.getFactory(PROJECT_ID))),
        activity: useQuery(workItemActivityQueryOptions(TEST_API.mastra.getFactory(PROJECT_ID), 'week')),
        decisions: useFactoryDecisionStatus(PROJECT_ID, ['pending', 'leased']),
      }),
      { inner },
    );
    await waitFor(() => expect(stream.open).toBe(true));
    await waitFor(() => {
      expect(rendered.result.current.starters.isError).toBe(true);
      expect(rendered.result.current.activity.isError).toBe(true);
    });
    await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);
    const before = { ...counted, decisions: requests.decisions };

    for (let frame = 0; frame < 2; frame += 1) {
      stream.push();
      await advance(rendered.client, PAST_ONE_REFRESH_GAP_MS);
    }

    expect(requests.decisions).toBe(before.decisions + 2);
    expect(counted).toEqual({ starters: before.starters, activity: before.activity });
    await waitForMutationsIdle(rendered.client);
  });
});
