// @vitest-environment jsdom
import type { SessionActivityResponse } from '@mastra/client-js';
import { useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { server } from '../../../test/msw-server';
import { renderWithProviders, TEST_BASE_URL, waitForMutationsIdle } from '../../../test/render';
import { factoryKeys } from '../keys';
import { resetSessionRunObserverForTests } from '../session-run-state';
import { useSessionRunObserver } from '../use-session-run-observer';

const FACTORY_ID = 'factory-1';
const SESSION_ID = 'session-1';
const PROJECT_URL = `${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}`;
const onRunFinished = vi.fn();

function stubProject(runningSessionIds: () => string[]) {
  const rows = { requests: 0 };
  server.use(
    http.get(`${PROJECT_URL}/session-activity`, () =>
      HttpResponse.json({
        runningSessionIds: runningSessionIds(),
        parkedSessionIds: [],
        cardStatuses: {},
        sessionHeldCardIds: [],
        sessionStatuses: {},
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

/** A host's sidebar: it reads the session list under the rows key the hook refreshes, and watches runs. */
function SidebarWithObserver() {
  useQuery({
    queryKey: [...factoryKeys.sessionRowsRoot(FACTORY_ID), 'sidebar'],
    queryFn: async ({ signal }) => (await fetch(`${PROJECT_URL}/session-rows`, { signal })).json(),
  });
  useSessionRunObserver(FACTORY_ID, { onRunFinished });
  return null;
}

async function refetchActivity(client: QueryClient) {
  await client.invalidateQueries({ queryKey: factoryKeys.sessionActivity(FACTORY_ID) });
  await waitForMutationsIdle(client);
}

beforeEach(() => {
  resetSessionRunObserverForTests();
  onRunFinished.mockClear();
});

describe('useSessionRunObserver', () => {
  describe('when a run it watched in flight ends', () => {
    it('reports the run and refreshes the session list once', async () => {
      let running = false;
      const rows = stubProject(() => (running ? [SESSION_ID] : []));
      const { queryClient } = renderWithProviders(<SidebarWithObserver />);
      await waitForMutationsIdle(queryClient);
      expect(rows.requests).toBe(1);

      running = true;
      await refetchActivity(queryClient);
      expect(onRunFinished).not.toHaveBeenCalled();
      expect(rows.requests).toBe(1);

      running = false;
      await refetchActivity(queryClient);
      expect(onRunFinished).toHaveBeenCalledTimes(1);
      expect(rows.requests).toBe(2);

      await refetchActivity(queryClient);
      expect(onRunFinished).toHaveBeenCalledTimes(1);
      expect(rows.requests).toBe(2);
    });
  });

  describe('when the run was already over as the tab opened', () => {
    it('stays silent', async () => {
      stubProject(() => []);
      const { queryClient } = renderWithProviders(<SidebarWithObserver />);
      await waitForMutationsIdle(queryClient);
      await refetchActivity(queryClient);
      expect(onRunFinished).not.toHaveBeenCalled();
    });
  });

  describe('when a run it watched ends while the sidebar is away', () => {
    it('reports once when the sidebar comes back', async () => {
      let running = true;
      stubProject(() => (running ? [SESSION_ID] : []));
      const first = renderWithProviders(<SidebarWithObserver />);
      await waitForMutationsIdle(first.queryClient);
      first.unmount();

      running = false;
      const second = renderWithProviders(<SidebarWithObserver />);
      await waitForMutationsIdle(second.queryClient);
      expect(onRunFinished).toHaveBeenCalledTimes(1);
      second.unmount();

      const third = renderWithProviders(<SidebarWithObserver />);
      await waitForMutationsIdle(third.queryClient);
      expect(onRunFinished).toHaveBeenCalledTimes(1);
    });
  });
});
