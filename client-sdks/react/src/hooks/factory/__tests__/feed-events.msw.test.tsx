// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MastraReactProvider } from '../../../mastra-react-provider';
import { server } from '../../../test/msw-server';
import { TEST_BASE_URL, waitForMutationsIdle } from '../../../test/render';
import { FactoryBasePathProvider } from '../context';
import { FeedEventsProvider } from '../feed-events-provider';
import { HIDDEN_STREAM_GRACE_MS } from '../use-document-visible';
import { useSessionCardsQuery } from '../use-work-items';

const PROJECT_ID = 'project-1';
/** The provider's retry delay, plus room for the request to land. */
const PAST_ONE_RETRY_MS = 5_000;

const projectUrl = (basePath = '/web/factory') => `${TEST_BASE_URL}${basePath}/projects/${PROJECT_ID}`;

/** A feed stream a test writes to: `push` writes a `feed` frame and `close` ends the stream. */
function pushableFeedStream(basePath?: string) {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let opens = 0;
  const handler = http.get(`${projectUrl(basePath)}/feed-events`, () => {
    opens += 1;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
        cancel() {
          controller = undefined;
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  return {
    handler,
    get opens() {
      return opens;
    },
    get open() {
      return controller !== undefined;
    },
    push() {
      controller?.enqueue(encoder.encode('event: feed\ndata: {}\n\n'));
    },
    close() {
      controller?.close();
      controller = undefined;
    },
  };
}

function countCardReads(count: () => void, basePath?: string) {
  return http.get(`${projectUrl(basePath)}/work-items`, () => {
    count();
    return HttpResponse.json({ workItems: [] });
  });
}

function renderBoard(basePath?: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => {
    const feed = <FeedEventsProvider factoryProjectId={PROJECT_ID}>{children}</FeedEventsProvider>;
    return (
      <MastraReactProvider baseUrl={TEST_BASE_URL}>
        <QueryClientProvider client={queryClient}>
          {basePath ? <FactoryBasePathProvider basePath={basePath}>{feed}</FactoryBasePathProvider> : feed}
        </QueryClientProvider>
      </MastraReactProvider>
    );
  };
  return { ...renderHook(() => useSessionCardsQuery(PROJECT_ID), { wrapper }), queryClient };
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
}

// Unmounted before the handlers reset: a provider left mounted keeps opening streams into the next test.
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setVisibility('visible');
});

describe('FeedEventsProvider', () => {
  describe('when the feed is open', () => {
    it("refreshes the board from the feed under the host's own Factory path", async () => {
      const stream = pushableFeedStream('/factory');
      let cardReads = 0;
      server.use(
        stream.handler,
        countCardReads(() => (cardReads += 1), '/factory'),
      );

      const rendered = renderBoard('/factory');
      await waitFor(() => expect(stream.open).toBe(true));
      await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));
      // The connection itself refreshes the board once; only a read after that comes from the frame.
      await waitFor(() => expect(cardReads).toBe(2));
      const before = cardReads;

      stream.push();
      // Board refreshes are spaced five seconds apart, so the frame's refresh lands after the connection's.
      await waitFor(() => expect(cardReads).toBeGreaterThan(before), { timeout: 6_000 });
    }, 10_000);

    it('reconnects after a drop and catches up on what the closed stream never announced', async () => {
      const stream = pushableFeedStream();
      let cardReads = 0;
      server.use(
        stream.handler,
        countCardReads(() => (cardReads += 1)),
      );

      const rendered = renderBoard();
      await waitFor(() => expect(stream.open).toBe(true));
      await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));
      await waitForMutationsIdle(rendered.queryClient);
      const before = cardReads;

      stream.close();
      await waitFor(() => expect(stream.opens).toBe(2), { timeout: PAST_ONE_RETRY_MS });
      // Nothing on the wire said what changed while the stream was down.
      await waitFor(() => expect(cardReads).toBeGreaterThan(before), { timeout: PAST_ONE_RETRY_MS });
    });

    it('keeps the stream through a quick tab switch', async () => {
      const stream = pushableFeedStream();
      server.use(
        stream.handler,
        countCardReads(() => {}),
      );

      const rendered = renderBoard();
      await waitFor(() => expect(stream.open).toBe(true));
      await waitForMutationsIdle(rendered.queryClient);
      vi.useFakeTimers({ shouldAdvanceTime: true });

      act(() => setVisibility('hidden'));
      act(() => vi.advanceTimersByTime(HIDDEN_STREAM_GRACE_MS - 1_000));
      act(() => setVisibility('visible'));
      await act(() => vi.advanceTimersByTimeAsync(50));
      expect(stream.open).toBe(true);
      expect(stream.opens).toBe(1);
    });

    it('releases the stream when the tab is left hidden and catches up when it comes back', async () => {
      const stream = pushableFeedStream();
      let cardReads = 0;
      server.use(
        stream.handler,
        countCardReads(() => (cardReads += 1)),
      );

      const rendered = renderBoard();
      await waitFor(() => expect(stream.open).toBe(true));
      await waitFor(() => expect(rendered.result.current.isSuccess).toBe(true));
      await waitForMutationsIdle(rendered.queryClient);
      vi.useFakeTimers({ shouldAdvanceTime: true });

      act(() => setVisibility('hidden'));
      act(() => vi.advanceTimersByTime(HIDDEN_STREAM_GRACE_MS));
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      const before = cardReads;
      // Released, not retried: a hidden tab opens nothing until it is looked at again.
      expect(stream.opens).toBe(1);

      act(() => setVisibility('visible'));
      await waitFor(() => expect(stream.opens).toBe(2));
      // A tab left hidden holds no stream, so nothing announced what landed meanwhile.
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      await waitFor(() => expect(cardReads).toBeGreaterThan(before));
      await waitForMutationsIdle(rendered.queryClient);
    });
  });

  describe('when the feed is refused', () => {
    it('stops reconnecting once the stream is refused', async () => {
      let opens = 0;
      server.use(
        http.get(`${projectUrl()}/feed-events`, () => {
          opens += 1;
          return new HttpResponse(null, { status: 401 });
        }),
        countCardReads(() => {}),
      );

      renderBoard();
      await waitFor(() => expect(opens).toBe(1));
      vi.useFakeTimers({ shouldAdvanceTime: true });

      // A refused stream never heals by retrying; the fallback poll carries on.
      await act(() => vi.advanceTimersByTimeAsync(PAST_ONE_RETRY_MS));
      expect(opens).toBe(1);
    });
  });
});
