import type { FactoryDecisionSummary } from '@internal/factory-contract';
import { boardPhasesRequestFromSearch } from '@mastra/playground-ui/domains/factory';
import { prefetchBoardContent } from '@mastra/react/hooks/factory';
import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, onTestFinished } from 'vitest';

import { server } from '../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_API, TEST_BASE_URL, waitForMutationsIdle } from '../../../e2e/ui/render';
import { createQueryClient } from '../../query-client';
import { createAppRoutes } from '../router';
import { FACTORY_ID, stubWorkBoard } from './workBoardStubs';

const API = `/web/factory/projects/${FACTORY_ID}`;

/** A phase run that failed on the board's card: the card says why from the card's run state. */
const failedRun = {
  id: 'decision-1',
  evaluationId: 'evaluation-1',
  workItemId: 'recent-card',
  type: 'invokeSkill',
  role: 'work',
  status: 'failed',
  attempts: 1,
  failureOccurrence: 1,
  source: null,
  failureCode: null,
  canRetry: true,
  lastError: 'Agent run ended in error',
  createdAt: '2026-08-04T00:00:00.000Z',
  updatedAt: '2026-08-04T00:01:00.000Z',
  completedAt: null,
} satisfies FactoryDecisionSummary;

/** The paths of the project's board reads sent from now on. */
function recordBoardReads() {
  const paths: string[] = [];
  const record = ({ request }: { request: Request }) => {
    const { pathname } = new URL(request.url);
    if (request.method === 'GET' && pathname.startsWith(API)) paths.push(pathname.slice(API.length));
  };
  server.events.on('request:start', record);
  onTestFinished(() => {
    server.events.removeListener('request:start', record);
  });
  return paths;
}

describe('Board prefetch', () => {
  it('sends every read the board opens with, so the board sends none of its own', async () => {
    stubWorkBoard();
    server.use(
      http.get(`${TEST_BASE_URL}${API}/decisions`, () => HttpResponse.json({ decisions: [failedRun] })),
      http.get(`${TEST_BASE_URL}${API}/work-items/recent-card/run-state`, () =>
        HttpResponse.json({
          runState: {
            state: 'needs_attention',
            phase: 'triage',
            probes: 0,
            attempts: 1,
            failure: 'run_failed',
            reason: 'Agent run ended in error',
          },
        }),
      ),
    );
    // The app's client: what a loader fetched stays fresh for the page that reads it next.
    const client = createQueryClient();
    const prefetched = recordBoardReads();
    prefetchBoardContent(client, TEST_API.mastra.getFactory(FACTORY_ID), {
      board: 'work',
      view: boardPhasesRequestFromSearch('work', new URLSearchParams()),
    });
    await waitForMutationsIdle(client);
    expect(prefetched).toEqual(
      expect.arrayContaining([
        '/boards/work/phases',
        '/boards',
        '/decisions',
        '/work-items/recent-card/run-state',
        '/run-queue',
        '/session-activity',
        '/intake-routes',
        '/work-items/filter-options',
        '/audit',
      ]),
    );

    const sent = recordBoardReads();
    const router = createMemoryRouter(createAppRoutes(), { initialEntries: [`/factories/${FACTORY_ID}/work`] });
    renderWithProviders(<RouterProvider router={router} />, client);

    expect(await screen.findByText('Moved recently')).toBeInTheDocument();
    await waitForMutationsIdle(client);
    expect(sent.filter(path => prefetched.includes(path))).toEqual([]);
  });
});
