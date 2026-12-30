import { setTimeout as sleep } from 'node:timers/promises';

import { useQuery } from '@tanstack/react-query';
import { waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';

import { server } from '../../../e2e/ui/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '../../../e2e/ui/render';
import { useKnowledgeLiveUpdates } from '../useKnowledgeGraph';

const PROJECT_ID = 'project-1';
const EVENTS_URL = `${TEST_BASE_URL}/web/factory/projects/${PROJECT_ID}/knowledge/events`;
/** The hook's retry delay, plus room for the request to land. */
const PAST_ONE_RETRY_MS = 4_000;

/** A Knowledge change stream the test writes to; `opens` counts how often the hook connected. */
function serveChanges(answer?: () => Response) {
  const encoder = new TextEncoder();
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  const opens = { count: 0 };
  server.use(
    http.get(EVENTS_URL, () => {
      opens.count += 1;
      if (answer) return answer();
      const body = new ReadableStream<Uint8Array>({ start: controller => void (source = controller) });
      return new HttpResponse(body, { headers: { 'Content-Type': 'text/event-stream' } });
    }),
  );
  return {
    opens,
    change: () =>
      source?.enqueue(
        encoder.encode(
          'event: change\ndata: {"kind":"page","op":"update","pageId":"p1","at":"2026-12-04T00:00:00.000Z"}\n\n',
        ),
      ),
    garble: () => source?.enqueue(encoder.encode('event: change\ndata: not json\n\n')),
  };
}

/** The live updates beside one of the project's Knowledge reads, counting how often that read runs. */
function renderLiveKnowledge() {
  const reads = { count: 0 };
  const view = renderHookWithProviders(() => {
    useQuery({
      queryKey: ['factory', 'knowledge-page', PROJECT_ID],
      queryFn: () => ++reads.count,
    });
    return useKnowledgeLiveUpdates(PROJECT_ID);
  });
  return { reads, view };
}

describe('useKnowledgeLiveUpdates', () => {
  it("re-reads the project's Knowledge when a change arrives", async () => {
    const stream = serveChanges();
    const { reads, view } = renderLiveKnowledge();
    await waitFor(() => expect(view.result.current).toBe(true));
    await waitFor(() => expect(reads.count).toBe(2));

    stream.change();

    await waitFor(() => expect(reads.count).toBe(3));
  });

  it('stops reconnecting once the stream is refused', async () => {
    const stream = serveChanges(() => HttpResponse.json({ message: 'Sign in again.' }, { status: 401 }));
    const { view } = renderLiveKnowledge();
    await waitFor(() => expect(stream.opens.count).toBe(1));

    await sleep(PAST_ONE_RETRY_MS);

    expect(stream.opens.count).toBe(1);
    expect(view.result.current).toBe(false);
  }, 10_000);

  it('opens a new stream after one drops', async () => {
    const stream = serveChanges(
      () => new HttpResponse(': bye\n\n', { headers: { 'Content-Type': 'text/event-stream' } }),
    );
    renderLiveKnowledge();
    await waitFor(() => expect(stream.opens.count).toBe(1));

    await waitFor(() => expect(stream.opens.count).toBe(2), { timeout: PAST_ONE_RETRY_MS });
  }, 10_000);

  it('reconnects and re-reads Knowledge after a change it cannot read', async () => {
    const stream = serveChanges();
    const { reads, view } = renderLiveKnowledge();
    await waitFor(() => expect(view.result.current).toBe(true));
    await waitFor(() => expect(reads.count).toBe(2));

    stream.garble();

    await waitFor(() => expect(stream.opens.count).toBe(2), { timeout: PAST_ONE_RETRY_MS });
    await waitFor(() => expect(reads.count).toBe(3));
  }, 10_000);
});
