// @vitest-environment jsdom
import type { SessionActivityResponse } from '@mastra/client-js';
import { factoryKeys } from '@mastra/react/hooks/factory';
import { useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { saveDoneSound } from '../preferences/done-sound';
import { SessionRunObserver } from './session-run-observer';
import { resetSessionRunObserverForTests } from './session-run-state';
import { server } from '@/test/msw-server';
import { renderWithProviders, TEST_BASE_URL, waitForMutationsIdle } from '@/test/render';

const FACTORY_ID = 'factory-1';
const SESSION_ID = 'session-1';
const PROJECT_URL = `${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}`;
const oscillatorStart = vi.fn();

class AudioContextStub {
  state = 'running';
  currentTime = 0;
  destination = {};

  resume = vi.fn();

  createOscillator() {
    return { type: 'sine', frequency: { value: 0 }, connect: vi.fn(), start: oscillatorStart, stop: vi.fn() };
  }

  createGain() {
    return { gain: { value: 0, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn() };
  }
}

function stubProject(runningSessionIds: () => string[]) {
  const rows = { requests: 0 };
  server.use(
    http.get(`${PROJECT_URL}/session-activity`, () =>
      HttpResponse.json({
        runningSessionIds: runningSessionIds(),
        parkedSessionIds: [],
        cardStatuses: {},
        sessionHeldCardIds: [],
        cards: { working: 0, waiting: 0 },
      } satisfies SessionActivityResponse),
    ),
    http.get(`${PROJECT_URL}/session-rows`, () => {
      rows.requests += 1;
      return HttpResponse.json({ groups: [] });
    }),
  );
  return rows;
}

/** A session list reads under the rows key the observer refreshes. */
function SidebarWithObserver() {
  useQuery({
    queryKey: [...factoryKeys.sessionRowsRoot(FACTORY_ID), 'sidebar'],
    queryFn: async ({ signal }) => (await fetch(`${PROJECT_URL}/session-rows`, { signal })).json(),
  });
  return <SessionRunObserver factoryId={FACTORY_ID} />;
}

async function refetchActivity(client: QueryClient) {
  await client.invalidateQueries({ queryKey: factoryKeys.sessionActivity(FACTORY_ID) });
  await waitForMutationsIdle(client);
}

beforeEach(() => {
  resetSessionRunObserverForTests();
  oscillatorStart.mockClear();
  saveDoneSound('arcade');
  Object.defineProperty(window, 'AudioContext', { configurable: true, value: AudioContextStub });
});

describe('SessionRunObserver', () => {
  it('rings and refreshes the session list once when a run it watched in flight ends', async () => {
    let running = false;
    const rows = stubProject(() => (running ? [SESSION_ID] : []));
    const { queryClient } = renderWithProviders(<SidebarWithObserver />);
    await waitForMutationsIdle(queryClient);
    expect(rows.requests).toBe(1);

    running = true;
    await refetchActivity(queryClient);
    expect(oscillatorStart).not.toHaveBeenCalled();
    expect(rows.requests).toBe(1);

    running = false;
    await refetchActivity(queryClient);
    expect(oscillatorStart).toHaveBeenCalled();
    expect(rows.requests).toBe(2);

    oscillatorStart.mockClear();
    await refetchActivity(queryClient);
    expect(oscillatorStart).not.toHaveBeenCalled();
    expect(rows.requests).toBe(2);
  });

  it('stays silent for a run already over when the tab opened', async () => {
    stubProject(() => []);
    const { queryClient } = renderWithProviders(<SidebarWithObserver />);
    await waitForMutationsIdle(queryClient);
    await refetchActivity(queryClient);
    expect(oscillatorStart).not.toHaveBeenCalled();
  });

  it('rings once when the sidebar comes back after a run it watched ended while it was away', async () => {
    let running = true;
    stubProject(() => (running ? [SESSION_ID] : []));
    const first = renderWithProviders(<SidebarWithObserver />);
    await waitForMutationsIdle(first.queryClient);
    first.unmount();

    running = false;
    const second = renderWithProviders(<SidebarWithObserver />);
    await waitForMutationsIdle(second.queryClient);
    expect(oscillatorStart).toHaveBeenCalled();
    oscillatorStart.mockClear();
    second.unmount();

    const third = renderWithProviders(<SidebarWithObserver />);
    await waitForMutationsIdle(third.queryClient);
    expect(oscillatorStart).not.toHaveBeenCalled();
  });
});
