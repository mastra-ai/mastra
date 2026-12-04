import { FeedEventsProvider, pullRequestSubscriptionsQueryOptions, useFactoryWeb } from '@mastra/react/hooks/factory';
import { useQuery } from '@tanstack/react-query';
import { act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { pushableFeedStream } from '../../../e2e/ui/feed-stream';
import { server } from '../../../e2e/ui/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../../e2e/ui/render';
import type { SessionPullRequestTarget } from '../useSessionPullRequestSubscriptions';
import { useSessionPullRequestSubscriptions } from '../useSessionPullRequestSubscriptions';

const PROJECT_ID = 'project-1';
const WITHIN_A_SECOND_MS = 900;
const PAST_ONE_REFRESH_GAP_MS = 6_000;
const SEVERAL_OLD_POLLS_MS = 20_000;

const target: SessionPullRequestTarget = { sessionId: 'session-1', threadId: 'thread-1', provider: 'github' };

const openSubscription = {
  id: 'subscription-42',
  repoFullName: 'acme/app',
  pullRequestNumber: 42,
  status: 'open',
  url: 'https://github.com/acme/app/pull/42',
  updatedAt: '2026-07-22T00:00:00.000Z',
};

function inner({ children }: { children: ReactNode }) {
  return <FeedEventsProvider factoryProjectId={PROJECT_ID}>{children}</FeedEventsProvider>;
}

function countSubscriptionReads(subscriptions = [openSubscription]) {
  const stream = pushableFeedStream(PROJECT_ID);
  const reads = { count: 0 };
  server.use(
    stream.handler,
    http.get(`${TEST_BASE_URL}/web/github/subscriptions`, () => {
      reads.count += 1;
      return HttpResponse.json({ subscriptions });
    }),
  );
  return { stream, reads };
}

async function renderQuietSidebarSession(subscriptions = [openSubscription]) {
  const { stream, reads } = countSubscriptionReads(subscriptions);
  const { result } = renderHookWithProviders(
    () => useSessionPullRequestSubscriptions({ targets: [target], enabled: true }),
    { inner },
  );
  await waitFor(() => expect(stream.open).toBe(true));
  await waitFor(() => expect(result.current[target.sessionId]).toHaveLength(subscriptions.length));
  await act(() => vi.advanceTimersByTimeAsync(PAST_ONE_REFRESH_GAP_MS));
  return { stream, reads };
}

describe('useSessionPullRequestSubscriptions', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads an open pull request again within a second of the feed announcing a change', async () => {
    const { stream, reads } = await renderQuietSidebarSession();
    const before = reads.count;

    stream.push();
    await act(() => vi.advanceTimersByTimeAsync(WITHIN_A_SECOND_MS));

    await waitFor(() => expect(reads.count).toBe(before + 1));
  });

  it.each([
    { situation: 'no subscription follows', subscriptions: [] },
    { situation: 'is already merged', subscriptions: [{ ...openSubscription, status: 'merged' }] },
  ])('reads a pull request that $situation once, whatever the feed announces', async ({ subscriptions }) => {
    const { stream, reads } = await renderQuietSidebarSession(subscriptions);
    const before = reads.count;

    stream.push();
    await act(() => vi.advanceTimersByTimeAsync(PAST_ONE_REFRESH_GAP_MS));

    expect(reads.count).toBe(before);
  });

  it('reads a pull request again on the next board refresh when its first read failed', async () => {
    const { stream } = countSubscriptionReads();
    const failures = { count: 0 };
    server.use(
      http.get(
        `${TEST_BASE_URL}/web/github/subscriptions`,
        () => {
          failures.count += 1;
          return new HttpResponse(null, { status: 500 });
        },
        { once: true },
      ),
    );
    const { result } = renderHookWithProviders(
      () => useSessionPullRequestSubscriptions({ targets: [target], enabled: true }),
      { inner },
    );
    await waitFor(() => expect(stream.open).toBe(true));
    await waitFor(() => expect(failures.count).toBe(1));

    stream.push();
    await act(() => vi.advanceTimersByTimeAsync(PAST_ONE_REFRESH_GAP_MS));

    await waitFor(() => expect(result.current[target.sessionId]).toHaveLength(1));
  });

  it('asks nothing while the feed is connected and silent, even with a pull request open', async () => {
    const { reads } = await renderQuietSidebarSession();
    const before = reads.count;

    await act(() => vi.advanceTimersByTimeAsync(SEVERAL_OLD_POLLS_MS));

    expect(reads.count).toBe(before);
  });

  it('reads a session shown in the sidebar and on its own page once', async () => {
    const { reads } = countSubscriptionReads();
    const { result } = renderHookWithProviders(() => ({
      sidebar: useSessionPullRequestSubscriptions({ targets: [target], enabled: true }),
      page: useQuery(
        pullRequestSubscriptionsQueryOptions(useFactoryWeb(), target.sessionId, target.threadId, target.provider),
      ),
    }));
    await waitFor(() => expect(result.current.page.data).toHaveLength(1));
    expect(result.current.sidebar[target.sessionId]).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(WITHIN_A_SECOND_MS));

    expect(reads.count).toBe(1);
  });

  it("reads a session page's own subscriptions again when the feed announces a change", async () => {
    const { stream, reads } = countSubscriptionReads();
    const { result } = renderHookWithProviders(
      () =>
        useQuery(pullRequestSubscriptionsQueryOptions(useFactoryWeb(), target.sessionId, target.threadId, 'github')),
      { inner },
    );
    await waitFor(() => expect(stream.open).toBe(true));
    await waitFor(() => expect(result.current.data).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(PAST_ONE_REFRESH_GAP_MS));
    const before = reads.count;

    stream.push();
    await act(() => vi.advanceTimersByTimeAsync(WITHIN_A_SECOND_MS));

    await waitFor(() => expect(reads.count).toBe(before + 1));
  });
});
