import type { FactoryTransitionResultRejected, FactoryDecisionSummary } from '@internal/factory-contract';
import { Toaster } from '@mastra/playground-ui/components/Toaster';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { createMemoryRouter, matchRoutes, RouterProvider } from 'react-router';
import { describe, expect, it } from 'vitest';

import { queryKeys } from '../../api/keys';
import { workBoardInfo } from '../../../e2e/ui/board-catalog';
import { listedRepository } from '../../../e2e/ui/factory-projects';
import { pushableFeedStream } from '../../../e2e/ui/feed-stream';
import { server } from '../../../e2e/ui/msw-server';
import { renderWithProviders, TEST_BASE_URL, waitForMutationsIdle } from '../../../e2e/ui/render';
import type { GithubIssue } from '../domains/factory/services/factory';
import { createAppRoutes } from '../router';
import { saveKanbanView } from './boardLayoutQueries';
import { providerFactsCard } from './fixtures/providerFactsCard';

const FACTORY_ID = 'fp-1';
const REPO_ID = 'repo-1';
const ITEM_ID = 'item-1';
const SESSION_ID = 'session-1';
const THREAD_ID = 'thread-1';

const workItem = {
  id: ITEM_ID,
  orgId: 'org-1',
  createdBy: 'user-1',
  githubProjectId: FACTORY_ID,
  factoryProjectId: FACTORY_ID,
  source: 'github-issue',
  sourceKey: 'github-issue:1',
  parentWorkItemId: null,
  title: 'Fix login bug',
  url: null,
  stages: ['triage'],
  stageHistory: [],
  sessions: {
    chat: {
      sessionId: SESSION_ID,
      branch: 'fix-login',
      threadId: THREAD_ID,
      startedBy: 'user-1',
    },
  },
  metadata: {},
  revision: 1,
  createdAt: '2026-07-18T00:00:00.000Z',
  updatedAt: '2026-07-18T00:00:00.000Z',
};

const relatedPullRequest = {
  ...workItem,
  id: 'review-1',
  factoryProjectId: FACTORY_ID,
  externalSource: {
    integrationId: 'github',
    type: 'pull-request',
    externalId: 'github-pr:21565',
    url: 'https://github.com/acme/app/pull/21565',
  },
  parentWorkItemId: ITEM_ID,
  title: 'Review login fix',
  stages: ['review'],
  sessions: {},
  metadata: { number: 21565, state: 'open' },
};

const manualWorkItem = {
  id: 'manual-1',
  orgId: 'org-1',
  createdBy: 'user-1',
  factoryProjectId: FACTORY_ID,
  externalSource: null,
  parentWorkItemId: null,
  title: 'Plan onboarding',
  stages: ['intake'],
  stageHistory: [],
  sessions: {},
  metadata: {},
  revision: 1,
  createdAt: '2026-07-28T00:00:00.000Z',
  updatedAt: '2026-07-28T00:00:00.000Z',
};

const jiraIssue = {
  id: 'jira-issue-acme-eng-42',
  identifier: 'ENG-42',
  title: 'Fix Jira intake sync',
  url: 'https://acme.atlassian.net/browse/ENG-42',
  author: 'grace',
  state: 'To Do',
  stateType: 'unstarted',
  priorityLabel: 'High',
  assignee: 'ada',
  project: 'ENG',
  site: 'acme.atlassian.net',
  labels: ['bug'],
  createdAt: '2026-09-18T00:00:00Z',
  updatedAt: '2026-09-18T01:00:00Z',
  sourceId: '10001',
};

const incidentioIssue = {
  id: 'incidentio:follow-up:01J0FOLLOWUP42',
  identifier: 'FU-42',
  title: 'Add retry to incident pager',
  url: 'https://app.incident.io/acme/follow-ups/42',
  author: 'grace',
  state: 'Outstanding',
  stateType: 'unstarted',
  priorityLabel: 'High',
  assignee: 'ada',
  incident: 'INC-7',
  labels: ['reliability'],
  createdAt: '2026-09-18T00:00:00Z',
  updatedAt: '2026-09-18T01:00:00Z',
  sourceId: 'incidentio-account-1',
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function createDataTransfer() {
  const values = new Map<string, string>();
  const types: string[] = [];
  return {
    types,
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    setData(type: string, value: string) {
      values.set(type, value);
      if (!types.includes(type)) types.push(type);
    },
    getData(type: string) {
      return values.get(type) ?? '';
    },
  };
}

/** A run a rule queued for the card, which the board shows as "Starting an automated run…". */
const automationStartingRun = {
  id: 'decision-1',
  evaluationId: 'evaluation-1',
  workItemId: ITEM_ID,
  type: 'invokeSkill',
  role: 'work',
  status: 'pending',
  attempts: 0,
  failureOccurrence: 0,
  source: null,
  failureCode: null,
  canRetry: true,
  lastError: null,
  createdAt: '2026-07-18T00:00:00.000Z',
  updatedAt: '2026-07-18T00:01:00.000Z',
  completedAt: null,
} satisfies FactoryDecisionSummary;

/** Stubs the Work board's data endpoints with one triage item and a gated transition. */
function stubBoardEndpoints() {
  const transitionGate = deferred();
  const transitionRequests: string[] = [];

  server.use(
    http.get(`${TEST_BASE_URL}/auth/me`, () =>
      HttpResponse.json({ authenticated: true, authEnabled: true, user: { userId: 'user-1' } }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
      HttpResponse.json({
        projects: [
          {
            id: FACTORY_ID,
            name: 'Acme Factory',
            repositories: [listedRepository(REPO_ID, 'acme/app', { branch: 'main' })],
          },
        ],
      }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
      HttpResponse.json({ workItems: [workItem] }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/decisions`, () =>
      HttpResponse.json({ decisions: [] }),
    ),
    http.post(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${ITEM_ID}/transition`, async () => {
      transitionRequests.push(ITEM_ID);
      await transitionGate.promise;
      return HttpResponse.json({
        result: {
          status: 'accepted',
          transitionId: 'transition-1',
          itemId: ITEM_ID,
          revision: 2,
          stage: 'planning',
          decisions: [],
        },
      });
    }),
    http.get(`${TEST_BASE_URL}/web/intake/config`, () =>
      HttpResponse.json({
        config: {
          github: { enabled: true, sourceIds: ['acme/app'] },
          linear: { enabled: false, sourceIds: null },
        },
      }),
    ),
    http.get(`${TEST_BASE_URL}/web/linear/status`, () =>
      HttpResponse.json({ enabled: false, connected: false, workspace: null }),
    ),
    http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/sessions`, () =>
      HttpResponse.json({
        sessions: [
          {
            id: 'session-row-1',
            sessionId: SESSION_ID,
            projectRepositoryId: REPO_ID,
            orgId: 'org-1',
            userId: 'user-1',
            branch: 'fix-login',
            baseBranch: 'main',
            sandboxId: null,
            sandboxWorkdir: '/repo',
            materializedAt: '2026-07-18T00:00:00.000Z',
            createdAt: '2026-07-18T00:00:00.000Z',
            updatedAt: '2026-07-18T00:00:00.000Z',
          },
        ],
      }),
    ),
  );

  return { transitionGate, transitionRequests };
}

function renderWorkBoard() {
  const router = createMemoryRouter(createAppRoutes(), { initialEntries: [`/factories/${FACTORY_ID}/work`] });
  return {
    ...renderWithProviders(
      <>
        <RouterProvider router={router} />
        <Toaster position="bottom-right" />
      </>,
    ),
    router,
  };
}

function stubJiraSource() {
  server.use(
    http.get(`${TEST_BASE_URL}/web/intake/config`, () =>
      HttpResponse.json({
        config: {
          github: { enabled: false, sourceIds: null },
          linear: { enabled: false, sourceIds: null },
          jira: { enabled: true, sourceIds: ['10001'] },
        },
      }),
    ),
    http.get(`${TEST_BASE_URL}/web/intake/bindings`, () =>
      HttpResponse.json({
        bindings: [{ integrationId: 'jira', sourceId: '10001', factoryProjectId: FACTORY_ID, board: 'work' }],
      }),
    ),
    http.get(`${TEST_BASE_URL}/web/jira/status`, () =>
      HttpResponse.json({
        enabled: true,
        configured: true,
        mode: 'platform',
        site: 'acme.atlassian.net',
        sites: ['acme.atlassian.net'],
        reason: 'ready',
      }),
    ),
  );
}

function stubIncidentioSource() {
  server.use(
    http.get(`${TEST_BASE_URL}/web/intake/config`, () =>
      HttpResponse.json({
        config: {
          github: { enabled: false, sourceIds: null },
          linear: { enabled: false, sourceIds: null },
          incidentio: { enabled: true, sourceIds: ['incidentio-account-1'] },
        },
      }),
    ),
    http.get(`${TEST_BASE_URL}/web/intake/bindings`, () =>
      HttpResponse.json({
        bindings: [
          {
            integrationId: 'incidentio',
            sourceId: 'incidentio-account-1',
            factoryProjectId: FACTORY_ID,
            board: 'work',
          },
        ],
      }),
    ),
    http.get(`${TEST_BASE_URL}/web/incidentio/status`, () =>
      HttpResponse.json({ enabled: true, configured: true, reason: 'ready' }),
    ),
  );
}

async function expectTooltipParts(parts: string[]) {
  const tooltip = await screen.findByRole('tooltip');
  for (const part of parts) expect(within(tooltip).getByText(part)).toBeVisible();
  expect(tooltip.querySelectorAll('[data-slot="metadata-item"]')).toHaveLength(parts.length);
}

describe('Board card pending states', () => {
  it('shows "Moving to …" on the card while a menu move is in flight, then clears it', async () => {
    const { transitionGate } = stubBoardEndpoints();
    const user = userEvent.setup();
    renderWorkBoard();

    const card = await screen.findByTestId('work-item-card');
    expect(card).toHaveTextContent('Fix login bug');

    await user.click(screen.getByRole('button', { name: 'Actions for Fix login bug' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Move to Planning' }));

    // In flight: the card narrates the destination via a live status row.
    const status = await screen.findByText('Moving to Planning…');
    expect(status.closest('[role="status"]')).not.toBeNull();

    // Server answered: the status row disappears.
    transitionGate.resolve();
    await waitFor(() => expect(screen.queryByText('Moving to Planning…')).not.toBeInTheDocument());
  });

  describe('when the server takes a move on and answers it later', () => {
    const INPUT_ID = 'input-1';

    /** A board whose server answers the move `202`, and whose feed stream the test writes. */
    async function submitMoveToPlanning() {
      stubBoardEndpoints();
      const stream = pushableFeedStream(FACTORY_ID);
      server.use(
        stream.handler,
        http.post(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/:itemId/transition`, () =>
          HttpResponse.json({ inputId: INPUT_ID }, { status: 202 }),
        ),
      );
      const user = userEvent.setup();
      const rendered = renderWorkBoard();
      await screen.findByTestId('work-item-card');
      await waitFor(() => expect(stream.open).toBe(true));

      await user.click(screen.getByRole('button', { name: 'Actions for Fix login bug' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Move to Planning' }));
      await screen.findByText('Moving to Planning…');
      return { stream, ...rendered };
    }

    it('keeps the card "Moving to …" past the 202, until the feed says the move landed', async () => {
      const { stream } = await submitMoveToPlanning();

      // The 202 is long answered, and another move's answer is none of this card's business.
      await act(() => delay(150));
      stream.move({ inputId: 'another-move', status: 'accepted' });
      await act(() => delay(150));
      expect(screen.getByText('Moving to Planning…')).toBeInTheDocument();

      stream.move({ inputId: INPUT_ID, status: 'accepted' });
      await waitFor(() => expect(screen.queryByText('Moving to Planning…')).not.toBeInTheDocument());
      expect(screen.queryByText(/busy/)).not.toBeInTheDocument();
    });

    it('puts the card back and says why, once, when the feed says the move was refused', async () => {
      const { stream } = await submitMoveToPlanning();
      const refusal = {
        inputId: INPUT_ID,
        status: 'rejected',
        code: 'card_busy',
        reason: "Another run can't start while this card is busy.",
      } as const;

      stream.move(refusal);
      await waitFor(() => expect(screen.queryByText('Moving to Planning…')).not.toBeInTheDocument());
      // The board's toast for a refused move, as when the server refuses at once; a repeat of the frame adds none.
      const toasts = () =>
        within(screen.getByRole('region', { name: /notifications/i })).queryAllByText(refusal.reason);
      await waitFor(() => expect(toasts()).toHaveLength(1));
      stream.move(refusal);
      await act(() => delay(150));
      expect(toasts()).toHaveLength(1);
    });
  });

  it('re-queues a failed rule effect from the card', async () => {
    stubBoardEndpoints();
    const retried: string[] = [];
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/decisions`, () =>
        HttpResponse.json({
          decisions: [
            {
              id: 'decision-1',
              evaluationId: 'evaluation-1',
              workItemId: ITEM_ID,
              type: 'invokeSkill',
              status: 'failed',
              attempts: 5,
              failureOccurrence: 1,
              source: null,
              failureCode: 'repository_clone_failed',
              canRetry: true,
              lastError: 'Command failed with ENOENT',
              createdAt: '2026-07-18T00:00:00.000Z',
              updatedAt: '2026-07-18T00:01:00.000Z',
              completedAt: null,
            },
          ],
        }),
      ),
      http.post(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/decisions/decision-1/retry`, () => {
        retried.push('decision-1');
        return HttpResponse.json({ decision: { id: 'decision-1', status: 'retry' } });
      }),
    );
    const user = userEvent.setup();
    const { client } = renderWorkBoard();

    // A terminal rule effect is only recoverable from the card, so the failure
    // row has to carry the action out of it.
    await user.click(await screen.findByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(retried).toEqual(['decision-1']));
    await waitForMutationsIdle(client);
  });

  it("says why a card's board run gave up on it in place of the generic failure, and the generic one where no run records it", async () => {
    stubBoardEndpoints();
    const failed = {
      id: 'decision-1',
      evaluationId: 'evaluation-1',
      workItemId: ITEM_ID,
      type: 'invokeSkill',
      status: 'failed',
      attempts: 5,
      failureOccurrence: 1,
      source: null,
      failureCode: 'run_failed',
      canRetry: true,
      lastError: 'The model broke.',
      createdAt: '2026-07-18T00:00:00.000Z',
      updatedAt: '2026-07-18T00:01:00.000Z',
      completedAt: null,
    };
    let runState: Record<string, unknown> | undefined;
    let decision: Record<string, unknown> = failed;
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/decisions`, () =>
        HttpResponse.json({ decisions: [decision] }),
      ),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${ITEM_ID}/run-state`, () =>
        HttpResponse.json(runState ? { runState } : {}),
      ),
    );

    // The default engine records no run state: the card keeps the generic failure.
    const first = renderWorkBoard();
    const card = await screen.findByRole('article', { name: 'Fix login bug' });
    expect(await within(card).findByText('Automated run could not start')).toBeVisible();
    first.unmount();

    runState = {
      state: 'needs_attention',
      phase: 'execute',
      probes: 0,
      attempts: 5,
      failure: 'run_failed',
      reason: 'Agent run ended in error',
    };
    renderWorkBoard();
    const flagged = await screen.findByRole('article', { name: 'Fix login bug' });
    expect(await within(flagged).findByText('Agent run ended in error')).toBeVisible();
    expect(within(flagged).queryByText('Automated run could not start')).not.toBeInTheDocument();
    expect(within(flagged).getByRole('button', { name: 'Retry' })).toBeVisible();
    cleanup();

    // A failed automatic move is not the run's to explain, whatever the run records.
    decision = { ...failed, id: 'decision-2', type: 'transition', failureCode: 'stale' };
    renderWorkBoard();
    const moved = await screen.findByRole('article', { name: 'Fix login bug' });
    expect(await within(moved).findByText('Automatic move failed')).toBeVisible();
    expect(within(moved).queryByText('Agent run ended in error')).not.toBeInTheDocument();
  });

  it('reenters a later held phase on a board without a pull request loop', async () => {
    stubBoardEndpoints();
    const requests: unknown[] = [];
    const ineligibleReads: string[] = [];
    // Without a review phase, the board has no pull request loop.
    const boardWithoutLoop = {
      ...workBoardInfo,
      phases: workBoardInfo.phases
        .filter(phase => phase.context !== 'review')
        .map(({ tools: _tools, ...phase }) => phase),
    };
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/boards`, () =>
        HttpResponse.json({
          boards: [
            {
              ...boardWithoutLoop,
              phases: boardWithoutLoop.phases
                .toSorted((a, b) => Number(b.id === 'triage') - Number(a.id === 'triage'))
                .map(phase =>
                  phase.id === 'triage'
                    ? { ...phase, transitions: [], nextPhases: [], title: 'No-loop Triage' }
                    : phase,
                ),
            },
          ],
        }),
      ),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({
          workItems: [
            { ...workItem, stages: ['triage', 'execute'] },
            { ...workItem, id: 'done-item', sourceKey: 'github-issue:2', title: 'Done item', stages: ['done'] },
            { ...workItem, id: 'resting-item', sourceKey: 'github-issue:3', title: 'Resting item', stages: ['intake'] },
          ],
        }),
      ),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${ITEM_ID}/run-state`, () =>
        HttpResponse.json({
          runState: { state: 'needs_attention', phase: 'execute', attempts: 1, probes: 0 },
        }),
      ),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/:itemId/run-state`, ({ params }) => {
        ineligibleReads.push(String(params.itemId));
        return HttpResponse.json({ runState: null });
      }),
      http.post(
        `${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${ITEM_ID}/transition`,
        async ({ request }) => {
          requests.push(await request.json());
          return HttpResponse.json({
            result: {
              status: 'accepted',
              transitionId: 'retry',
              itemId: ITEM_ID,
              revision: 2,
              stage: 'execute',
              decisions: [],
            },
          });
        },
      ),
    );
    const user = userEvent.setup();
    const { client } = renderWorkBoard();
    expect(await screen.findByText('No-loop Triage')).toBeVisible();
    const retry = await screen.findByRole('button', { name: 'Run this phase again' });
    await user.click(retry);
    await waitFor(() => expect(requests).toEqual([expect.objectContaining({ stage: 'execute', reenter: true })]));
    await waitForMutationsIdle(client);
    expect(screen.getByRole('article', { name: 'Done item' })).toBeVisible();
    expect(screen.getByRole('article', { name: 'Resting item' })).toBeVisible();
    expect(ineligibleReads).toEqual([]);
  });

  it('does not offer phase reentry for an interruption in a previous phase', async () => {
    stubBoardEndpoints();
    let reads = 0;
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${ITEM_ID}/run-state`, () => {
        reads += 1;
        return HttpResponse.json({
          runState: {
            state: 'needs_attention',
            phase: 'intake',
            reason: 'Previous phase interrupted',
            attempts: 1,
            probes: 0,
          },
        });
      }),
    );
    const { client } = renderWorkBoard();
    const card = await screen.findByRole('article', { name: 'Fix login bug' });
    await waitFor(() => expect(reads).toBeGreaterThan(0));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(within(card).queryByRole('button', { name: 'Run this phase again' })).not.toBeInTheDocument();
  });

  it("keeps the generic failure until the card's board run records the failure the card shows", async () => {
    stubBoardEndpoints();
    const failed = {
      id: 'decision-3',
      evaluationId: 'evaluation-1',
      workItemId: ITEM_ID,
      type: 'invokeSkill',
      status: 'failed',
      attempts: 1,
      failureOccurrence: 1,
      source: null,
      failureCode: 'run_overdue',
      canRetry: true,
      lastError: null,
      createdAt: '2026-07-18T00:00:00.000Z',
      updatedAt: '2026-07-18T00:01:00.000Z',
      completedAt: null,
    };
    let decision: Record<string, unknown> = failed;
    // The run still records the failure before this one: its reason is not this failure's.
    let runState: Record<string, unknown> = {
      state: 'needs_attention',
      phase: 'execute',
      probes: 0,
      attempts: 5,
      failure: 'run_failed',
      reason: 'Agent run ended in error',
    };
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/decisions`, () =>
        HttpResponse.json({ decisions: [decision] }),
      ),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${ITEM_ID}/run-state`, () =>
        HttpResponse.json({ runState }),
      ),
    );

    // Another failure of the same attempt count: still not the one the run records.
    decision = { ...failed, attempts: 5 };
    renderWorkBoard();
    const otherFailure = await screen.findByRole('article', { name: 'Fix login bug' });
    expect(await within(otherFailure).findByText('Automated run could not start')).toBeVisible();
    expect(within(otherFailure).queryByText('Agent run ended in error')).not.toBeInTheDocument();
    cleanup();

    // A board rule's refusal reaches the decision as a failure it can't name: its attempt tells it apart.
    decision = { ...failed, id: 'decision-4', failureCode: 'unknown' };
    renderWorkBoard();
    const refusedBefore = await screen.findByRole('article', { name: 'Fix login bug' });
    expect(await within(refusedBefore).findByText('Automated run could not start')).toBeVisible();
    expect(within(refusedBefore).queryByText('Agent run ended in error')).not.toBeInTheDocument();
    cleanup();

    // Once the run records the refusal, its reason is the card's.
    runState = {
      ...runState,
      phase: 'triage',
      attempts: 1,
      failure: 'forbidden',
      reason: "A board rule refused the run's move: the board refused the move",
    };
    renderWorkBoard();
    const refused = await screen.findByRole('article', { name: 'Fix login bug' });
    expect(
      await within(refused).findByText("A board rule refused the run's move: the board refused the move"),
    ).toBeVisible();
    // The board gave up on the run: Retry runs the phase again, in place of the refused decision's own.
    expect(within(refused).getByRole('button', { name: 'Run this phase again' })).toBeVisible();
    expect(within(refused).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  describe('a phase run the board stopped retrying', () => {
    function stubGivenUpCard(decisions: unknown[], runState: Record<string, unknown> | null) {
      stubBoardEndpoints();
      const requests: Record<string, unknown>[] = [];
      server.use(
        http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/decisions`, () =>
          HttpResponse.json({ decisions }),
        ),
        http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${ITEM_ID}/run-state`, () =>
          HttpResponse.json({ runState }),
        ),
        http.post(
          `${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${ITEM_ID}/transition`,
          async ({ request }) => {
            requests.push((await request.json()) as Record<string, unknown>);
            await delay(50);
            return HttpResponse.json({
              result: {
                status: 'accepted',
                transitionId: 'retry',
                itemId: ITEM_ID,
                revision: 2,
                stage: 'triage',
                decisions: [],
              },
            });
          },
        ),
      );
      return requests;
    }

    const givenUp = { state: 'needs_attention', phase: 'triage', probes: 0, attempts: 5 };

    it('says why the board gave up and runs the phase again once, however often Retry is clicked', async () => {
      const requests = stubGivenUpCard([], { ...givenUp, failure: 'run_failed', reason: 'Agent run ended in error' });
      const user = userEvent.setup();
      const { client } = renderWorkBoard();
      const card = await screen.findByRole('article', { name: 'Fix login bug' });
      expect(await within(card).findByText('Agent run ended in error')).toBeVisible();

      await user.dblClick(within(card).getByRole('button', { name: 'Run this phase again' }));
      await waitForMutationsIdle(client);
      expect(requests).toEqual([expect.objectContaining({ stage: 'triage', reenter: true, cause: 'card_action' })]);
    });

    it('says the board stopped retrying when its run records no reason', async () => {
      stubGivenUpCard([], givenUp);
      renderWorkBoard();
      const card = await screen.findByRole('article', { name: 'Fix login bug' });
      expect(await within(card).findByText('Factory stopped retrying this run')).toBeVisible();
      expect(within(card).getByRole('button', { name: 'Run this phase again' })).toBeVisible();
    });

    const failedDecision = {
      ...automationStartingRun,
      status: 'failed',
      attempts: 1,
      failureOccurrence: 1,
      lastError: 'git: command not found',
    };

    it('offers to run the phase again after a failure the board never retries', async () => {
      const requests = stubGivenUpCard(
        [{ ...failedDecision, failureCode: 'repository_git_missing', canRetry: false }],
        { ...givenUp, attempts: 1, failure: 'repository_git_missing', reason: 'Git is unavailable in the workspace' },
      );
      const user = userEvent.setup();
      const { client } = renderWorkBoard();
      const card = await screen.findByRole('article', { name: 'Fix login bug' });
      expect(await within(card).findByText('Git is unavailable in the workspace')).toBeVisible();
      // One Retry: the run's failed decision offers none of its own.
      expect(within(card).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

      await user.click(within(card).getByRole('button', { name: 'Run this phase again' }));
      await waitForMutationsIdle(client);
      expect(requests).toEqual([expect.objectContaining({ stage: 'triage', reenter: true, cause: 'card_action' })]);
    });

    // Retrying the failed decision as it is would start its run at attempt 1 while the board still counts
    // the five it gave up after, so the board would not hear of that run's failures.
    it('runs the phase again, not the failed run as it is, once the board gave up on it', async () => {
      const requests = stubGivenUpCard(
        [{ ...failedDecision, attempts: 5, failureCode: 'run_failed', canRetry: true }],
        {
          ...givenUp,
          failure: 'run_failed',
          reason: 'Agent run ended in error',
        },
      );
      const user = userEvent.setup();
      const { client } = renderWorkBoard();
      const card = await screen.findByRole('article', { name: 'Fix login bug' });
      expect(await within(card).findByText('Agent run ended in error')).toBeVisible();
      await user.click(await within(card).findByRole('button', { name: 'Run this phase again' }));
      expect(within(card).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
      await waitForMutationsIdle(client);
      expect(requests).toEqual([expect.objectContaining({ stage: 'triage', reenter: true, cause: 'card_action' })]);
    });

    it('keeps the failed run its own Retry when no board run gave up on it', async () => {
      stubGivenUpCard([{ ...failedDecision, failureCode: 'run_failed', canRetry: true }], null);
      const { client } = renderWorkBoard();
      const card = await screen.findByRole('article', { name: 'Fix login bug' });
      expect(await within(card).findByRole('button', { name: 'Retry' })).toBeVisible();
      await waitFor(() => expect(client.isFetching()).toBe(0));
      expect(within(card).queryByRole('button', { name: 'Run this phase again' })).not.toBeInTheDocument();
    });
  });

  it('opens the session a card shows from the card itself', async () => {
    stubBoardEndpoints();
    renderWorkBoard();

    const card = await screen.findByRole('article', { name: 'Fix login bug' });
    const cardLink = within(card).getByRole('link', { name: /Fix login bug$/ });
    expect(cardLink).toHaveAttribute('href', `/factories/${FACTORY_ID}/workspaces/${SESSION_ID}/threads/${THREAD_ID}`);
    const matches = matchRoutes(createAppRoutes(), cardLink.getAttribute('href') ?? '');
    expect(matches?.at(-1)?.route.path).toBe('workspaces/:sessionId/threads/:threadId');
  });

  it('shows a related PR as a compact link to the exact source item', async () => {
    const user = userEvent.setup();
    stubBoardEndpoints();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({ workItems: [workItem, relatedPullRequest] }),
      ),
    );
    renderWorkBoard();

    const card = await screen.findByRole('article', { name: 'Fix login bug' });

    const relatedLink = within(card).getByRole('link', {
      name: 'Open in GitHub: Review: PR #21565: Review login fix, Open pull request',
    });
    expect(relatedLink).toHaveTextContent('PR #21565');
    expect(relatedLink).not.toHaveTextContent('Review:');
    expect(relatedLink).toHaveAttribute('href', relatedPullRequest.externalSource.url);
    expect(relatedLink).toHaveAttribute('target', '_blank');
    expect(relatedLink).not.toHaveAttribute('title');

    await user.hover(relatedLink);
    await expectTooltipParts(['Review: PR #21565', 'Review login fix', 'Open pull request']);

    await user.unhover(relatedLink);
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    relatedLink.focus();
    await expectTooltipParts(['Review: PR #21565', 'Review login fix', 'Open pull request']);
  });

  it('names an internal related item without repeating its title', async () => {
    stubBoardEndpoints();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({
          workItems: [workItem, { ...manualWorkItem, parentWorkItemId: ITEM_ID }],
        }),
      ),
    );
    renderWorkBoard();

    const card = await screen.findByRole('article', { name: 'Fix login bug' });
    const relatedLink = within(card).getByRole('link', { name: 'Open Work item: Plan onboarding' });
    expect(relatedLink).toHaveAttribute('href', `/factories/${FACTORY_ID}/work`);
    expect(relatedLink).not.toHaveAttribute('target');
  });

  it('links a related card straight to its bound session thread', async () => {
    const liveRelatedPullRequest = {
      ...relatedPullRequest,
      sessions: {
        review: {
          sessionId: 'review-session',
          branch: 'review-pr',
          threadId: 'review-thread',
          startedBy: 'user-1',
        },
      },
    };
    stubBoardEndpoints();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({ workItems: [workItem, liveRelatedPullRequest] }),
      ),
    );
    const user = userEvent.setup();
    renderWorkBoard();
    const card = await screen.findByRole('article', { name: 'Fix login bug' });
    const relatedLink = await within(card).findByRole('link', {
      name: 'Open live session for Review: PR #21565: Review login fix, Open pull request',
    });
    expect(relatedLink).toHaveAttribute(
      'href',
      `/factories/${FACTORY_ID}/workspaces/review-session/threads/review-thread`,
    );
    expect(relatedLink).not.toHaveAttribute('target');
    expect(relatedLink.querySelector('[data-live-session-indicator]')).toBeInTheDocument();

    await user.hover(relatedLink);
    await expectTooltipParts(['Review: PR #21565', 'Review login fix', 'Open pull request', 'Live session']);
  });

  it('marks the cards that have a session and opens the others on a draft', async () => {
    stubBoardEndpoints();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({
          workItems: [workItem, { ...workItem, id: 'fresh-item', title: 'Unstarted work', sessions: {} }],
        }),
      ),
    );
    renderWorkBoard();

    const triage = within(await screen.findByTestId('board-column-triage'));
    const started = (await triage.findByText('Fix login bug')).closest<HTMLElement>('[data-testid="work-item-card"]');
    const unstarted = (await triage.findByText('Unstarted work')).closest<HTMLElement>(
      '[data-testid="work-item-card"]',
    );
    if (!started || !unstarted) throw new Error('Expected both work item cards');

    expect(within(started).getByText('Session')).toBeInTheDocument();
    expect(within(unstarted).queryByText('Session')).toBeNull();
    const draftLink = within(unstarted).getByRole('link', { name: /Unstarted work$/ });
    expect(draftLink).toHaveAttribute('href', `/factories/${FACTORY_ID}/cards/fresh-item`);
    const matches = matchRoutes(createAppRoutes(), draftLink.getAttribute('href') ?? '');
    expect(matches?.at(-1)?.route.path).toBe('cards/:workItemId');
  });

  it('offers "Open in GitHub" on review-board PR cards past intake', async () => {
    stubBoardEndpoints();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({
          workItems: [
            {
              ...workItem,
              id: 'pr-item',
              factoryProjectId: FACTORY_ID,
              title: 'Fix flaky retry',
              stages: ['review'],
              sessions: {},
              externalSource: {
                integrationId: 'github',
                type: 'pull-request',
                externalId: '77',
                url: 'https://github.com/acme/app/pull/77',
              },
            },
          ],
        }),
      ),
    );
    const user = userEvent.setup();
    const router = createMemoryRouter(createAppRoutes(), { initialEntries: [`/factories/${FACTORY_ID}/review`] });
    renderWithProviders(<RouterProvider router={router} />);

    await user.click(await screen.findByRole('button', { name: 'Actions for Fix flaky retry' }));
    const githubLink = await screen.findByRole('menuitem', { name: 'Open in GitHub' });
    expect(githubLink).toHaveAttribute('href', 'https://github.com/acme/app/pull/77');
    expect(githubLink).toHaveAttribute('target', '_blank');
  });

  it('opens GitHub and Linear intake issues in their external provider', async () => {
    stubBoardEndpoints();
    server.use(
      http.get(`${TEST_BASE_URL}/web/intake/config`, () =>
        HttpResponse.json({
          config: {
            github: { enabled: true, sourceIds: ['acme/app'] },
            linear: { enabled: true, sourceIds: ['linear-project-1'] },
          },
        }),
      ),
      http.get(`${TEST_BASE_URL}/web/intake/bindings`, () =>
        HttpResponse.json({
          bindings: [
            { integrationId: 'linear', sourceId: 'linear-project-1', factoryProjectId: FACTORY_ID, board: 'work' },
          ],
        }),
      ),
      http.get(`${TEST_BASE_URL}/web/linear/status`, () =>
        HttpResponse.json({ enabled: true, connected: true, workspace: { name: 'Acme', urlKey: 'acme' } }),
      ),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({
          workItems: [
            {
              ...workItem,
              id: 'github-item',
              factoryProjectId: FACTORY_ID,
              title: 'GitHub intake issue',
              stages: ['intake'],
              sessions: {},
              externalSource: {
                integrationId: 'github',
                type: 'issue',
                externalId: '42',
                url: 'https://github.com/acme/app/issues/42',
              },
            },
            {
              ...workItem,
              id: 'linear-item',
              factoryProjectId: FACTORY_ID,
              title: 'Linear intake issue',
              stages: ['intake'],
              sessions: {},
              externalSource: {
                integrationId: 'linear',
                type: 'issue',
                externalId: 'ENG-42',
                url: 'https://linear.app/acme/issue/ENG-42/linear-intake-issue',
              },
            },
          ],
        }),
      ),
    );
    const user = userEvent.setup();
    renderWorkBoard();

    await user.click(await screen.findByRole('button', { name: 'Actions for GitHub intake issue' }));
    const githubLink = await screen.findByRole('menuitem', { name: 'Open in GitHub' });
    expect(githubLink).toHaveAttribute('href', 'https://github.com/acme/app/issues/42');
    expect(githubLink).toHaveAttribute('target', '_blank');
    await user.keyboard('{Escape}');

    await user.click(await screen.findByRole('button', { name: 'Actions for Linear intake issue' }));
    const linearLink = await screen.findByRole('menuitem', { name: 'Open in Linear' });
    expect(linearLink).toHaveAttribute('href', 'https://linear.app/acme/issue/ENG-42/linear-intake-issue');
    expect(linearLink).toHaveAttribute('target', '_blank');
  });

  it('keeps an auto-materialized Jira card visible with the full work-item menu', async () => {
    // Auto-ingestion files the issue server-side; the board must show the filed
    // card (not drop both the candidate and the card) with Linear-equivalent actions.
    const materializedJiraItem = {
      ...manualWorkItem,
      id: 'jira-materialized-1',
      board: 'work',
      externalSource: {
        integrationId: 'jira',
        type: 'issue',
        externalId: jiraIssue.id,
        url: jiraIssue.url,
      },
      title: jiraIssue.title,
      stages: ['intake'],
      metadata: {
        identifier: jiraIssue.identifier,
        issueRef: jiraIssue.id,
        state: jiraIssue.state,
        stateType: jiraIssue.stateType,
        assignee: jiraIssue.assignee,
        author: jiraIssue.author,
        labels: jiraIssue.labels,
      },
    };
    stubBoardEndpoints();
    stubJiraSource();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({ workItems: [materializedJiraItem] }),
      ),
    );
    const user = userEvent.setup();
    const { client } = renderWorkBoard();
    await waitForMutationsIdle(client);

    // Exactly one card: the filed work item; the live candidate is deduped, not the card.
    const actions = await screen.findAllByRole('button', { name: 'Actions for Fix Jira intake sync' });
    expect(actions).toHaveLength(1);
    await user.click(actions[0]);

    // The filed Jira card carries the same menu a filed Linear card does.
    expect(await screen.findByRole('menuitem', { name: 'Investigate' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Plan' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Open in Jira' })).toHaveAttribute('href', jiraIssue.url);
    expect(screen.getByRole('menuitem', { name: 'Move to Planning' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Remove' })).toBeVisible();
  });

  it('keeps an auto-materialized incident.io card visible with the full work-item menu', async () => {
    // Auto-ingestion files the follow-up server-side; the board must show the
    // filed card (not drop both the candidate and the card) with the same menu.
    const materializedIncidentioItem = {
      ...manualWorkItem,
      id: 'incidentio-materialized-1',
      board: 'work',
      externalSource: {
        integrationId: 'incidentio',
        type: 'issue',
        externalId: incidentioIssue.id,
        url: incidentioIssue.url,
      },
      title: incidentioIssue.title,
      stages: ['intake'],
      metadata: {
        identifier: incidentioIssue.identifier,
        issueRef: incidentioIssue.id,
        state: incidentioIssue.state,
        stateType: incidentioIssue.stateType,
        assignee: incidentioIssue.assignee,
        author: incidentioIssue.author,
        labels: incidentioIssue.labels,
      },
    };
    stubBoardEndpoints();
    stubIncidentioSource();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({ workItems: [materializedIncidentioItem] }),
      ),
    );
    const user = userEvent.setup();
    const { client } = renderWorkBoard();
    await waitForMutationsIdle(client);

    // Exactly one card: the filed work item; the live candidate is deduped, not the card.
    const actions = await screen.findAllByRole('button', { name: 'Actions for Add retry to incident pager' });
    expect(actions).toHaveLength(1);
    await user.click(actions[0]);

    // The filed incident.io card carries the same menu a filed Linear card does.
    expect(await screen.findByRole('menuitem', { name: 'Investigate' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Plan' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Open in incident.io' })).toHaveAttribute('href', incidentioIssue.url);
    expect(screen.getByRole('menuitem', { name: 'Move to Planning' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Remove' })).toBeVisible();
  });

  it('identifies Slack-created work items as Slack instead of Manual', async () => {
    stubBoardEndpoints();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({
          workItems: [
            {
              ...workItem,
              id: 'slack-item',
              factoryProjectId: FACTORY_ID,
              title: 'Slack request',
              stages: ['execute'],
              sessions: {},
              externalSource: {
                integrationId: 'slack',
                type: 'slack-thread',
                externalId: 'slack:C-1:1700.42',
                url: 'https://app.slack.com/client/T-1/C-1/thread/C-1-170042',
              },
            },
          ],
        }),
      ),
    );
    renderWorkBoard();

    const title = await screen.findByText('Slack request');
    const card = title.closest<HTMLElement>('[data-testid="work-item-card"]');
    if (!card) throw new Error('Expected the title inside its work item card');
    expect(within(card).getByText('Slack:')).toBeInTheDocument();
    expect(within(card).queryByText('Manual:')).not.toBeInTheDocument();
  });

  it('ignores a card dropped back into its current column', async () => {
    const { transitionRequests } = stubBoardEndpoints();
    renderWorkBoard();

    // The sessions sidebar also names the card, so look in the card's column.
    const currentColumn = await screen.findByTestId('board-column-triage');
    const titleText = await within(currentColumn).findByText('Fix login bug');
    const card = titleText.closest<HTMLElement>('[data-testid="work-item-card"]');
    if (!card) throw new Error('Expected the title inside its work item card');
    const dataTransfer = createDataTransfer();

    fireEvent.dragStart(titleText, { dataTransfer });
    fireEvent.dragOver(currentColumn, { dataTransfer });
    fireEvent.drop(currentColumn, { dataTransfer });
    await delay(50);

    expect(transitionRequests).toEqual([]);
    expect(currentColumn).toContainElement(card);
  });

  it('moves a card when it is dropped into a collapsed empty Kanban column', async () => {
    const { transitionGate, transitionRequests } = stubBoardEndpoints();
    renderWorkBoard();
    await saveKanbanView(userEvent.setup());

    const card = await screen.findByTestId('work-item-card');
    const planningColumn = screen.getByTestId('board-column-planning');
    await waitFor(() => expect(planningColumn).toHaveAccessibleName('Planning, empty'));
    const dataTransfer = createDataTransfer();

    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.dragOver(planningColumn, { dataTransfer });
    expect(dataTransfer.dropEffect).toBe('move');
    fireEvent.drop(planningColumn, { dataTransfer });

    await waitFor(() => expect(transitionRequests).toEqual([ITEM_ID]));
    expect(within(planningColumn).getByTestId('work-item-card')).toHaveTextContent('Fix login bug');

    transitionGate.resolve();
    await waitFor(() => expect(screen.queryByText('Moving to Planning…')).not.toBeInTheDocument());
  });

  it('refuses a drop that would start a run while automation holds the card, but allows a resting lane', async () => {
    const { transitionGate, transitionRequests } = stubBoardEndpoints();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/decisions`, () =>
        HttpResponse.json({ decisions: [automationStartingRun] }),
      ),
    );
    const { client } = renderWorkBoard();
    const card = await screen.findByTestId('work-item-card');
    await within(card).findByText('Starting an automated run…');
    const dropInto = (stage: string) => {
      const column = screen.getByTestId(`board-column-${stage}`);
      const dataTransfer = createDataTransfer();
      fireEvent.dragStart(card, { dataTransfer });
      fireEvent.dragOver(column, { dataTransfer });
      fireEvent.drop(column, { dataTransfer });
    };

    dropInto('planning');
    expect(await screen.findByText("Another run can't start while this card is busy.")).toBeVisible();
    expect(within(card).getByText('Starting an automated run…')).toBeVisible();
    expect(transitionRequests).toEqual([]);

    dropInto('intake');
    await waitFor(() => expect(transitionRequests).toEqual([ITEM_ID]));
    transitionGate.resolve();
    await waitForMutationsIdle(client);
  });

  // Without the run queue the board cannot say who holds the card, so the server decides the move.
  it('sends a drop the board cannot judge, then puts the card back and toasts when the server refuses it', async () => {
    stubBoardEndpoints();
    const transitionRequests: unknown[] = [];
    let cardReads = 0;
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/decisions`, () =>
        HttpResponse.json({ decisions: [automationStartingRun] }),
      ),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/run-queue`, () =>
        HttpResponse.json({ error: 'unavailable' }, { status: 503 }),
      ),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () => {
        cardReads += 1;
        return HttpResponse.json({ workItems: [workItem] });
      }),
      http.post(
        `${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${ITEM_ID}/transition`,
        async ({ request }) => {
          transitionRequests.push(await request.json());
          const result: FactoryTransitionResultRejected = {
            status: 'rejected',
            transitionId: 'transition-busy',
            itemId: ITEM_ID,
            code: 'card_busy',
            reason: 'Another run cannot start on this card yet.',
          };
          return HttpResponse.json({ result }, { status: 422 });
        },
      ),
    );
    const { client } = renderWorkBoard();
    const triageColumn = await screen.findByTestId('board-column-triage');
    const card = await within(triageColumn).findByTestId('work-item-card');
    await within(card).findByText('Starting an automated run…');
    await waitFor(() => expect(client.isFetching()).toBe(0));
    const readsBeforeDrop = cardReads;
    const planningColumn = screen.getByTestId('board-column-planning');
    const dataTransfer = createDataTransfer();

    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.dragOver(planningColumn, { dataTransfer });
    fireEvent.drop(planningColumn, { dataTransfer });

    expect(await screen.findByText('Another run cannot start on this card yet.')).toBeVisible();
    expect(transitionRequests).toEqual([expect.objectContaining({ stage: 'planning', cause: 'board_drag' })]);
    await waitForMutationsIdle(client);
    expect(within(triageColumn).getByText('Fix login bug')).toBeVisible();
    expect(within(planningColumn).queryByTestId('work-item-card')).not.toBeInTheDocument();
    expect(cardReads).toBeGreaterThan(readsBeforeDrop);
  });

  it('sends a drop to the server once the read that held the card for its session fails to refresh', async () => {
    const { transitionGate, transitionRequests } = stubBoardEndpoints();
    server.use(
      http.get('*/api/agent-controller/:controllerId/active-runs', () =>
        HttpResponse.json({ runs: [{ runId: 'run-1', resourceId: SESSION_ID, threadId: THREAD_ID }] }),
      ),
    );
    const { client } = renderWorkBoard();
    const card = await screen.findByTestId('work-item-card');
    await waitFor(() => expect(card.querySelector('[data-live-session-indicator="working"]')).not.toBeNull());
    const dropIntoPlanning = () => {
      const column = screen.getByTestId('board-column-planning');
      const dataTransfer = createDataTransfer();
      fireEvent.dragStart(card, { dataTransfer });
      fireEvent.dragOver(column, { dataTransfer });
      fireEvent.drop(column, { dataTransfer });
    };
    dropIntoPlanning();
    expect(await screen.findByText("Another run can't start while this card is busy.")).toBeVisible();
    expect(transitionRequests).toEqual([]);

    server.use(
      http.get('*/api/agent-controller/:controllerId/active-runs', () => HttpResponse.json({ runs: [] })),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/session-activity`, () =>
        HttpResponse.json({ error: 'unavailable' }, { status: 503 }),
      ),
    );
    await client.refetchQueries({ queryKey: queryKeys.sessionActivity(FACTORY_ID) });
    // The board hears of the failed refresh on the next tick.
    await act(() => delay(0));
    dropIntoPlanning();

    await waitFor(() => expect(transitionRequests).toEqual([ITEM_ID]));
    transitionGate.resolve();
    await waitForMutationsIdle(client);
  });

  it('moves a mapped Linear card into a working lane without asking for a repository while intake config loads', async () => {
    const { transitionGate, transitionRequests } = stubBoardEndpoints();
    const configGate = deferred();
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects`, () =>
        HttpResponse.json({
          projects: [
            {
              id: FACTORY_ID,
              name: 'Acme Factory',
              repositories: [
                listedRepository(REPO_ID, 'acme/app', { branch: 'main' }),
                listedRepository('repo-2', 'acme/other', { branch: 'main' }),
              ],
            },
          ],
        }),
      ),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({
          workItems: [
            {
              ...workItem,
              factoryProjectId: FACTORY_ID,
              externalSource: { integrationId: 'linear', type: 'issue', externalId: 'linear:issue-1' },
              stages: ['review'],
              sessions: {},
              metadata: { linearProjectId: 'linear-project-1' },
            },
          ],
        }),
      ),
      http.get(`${TEST_BASE_URL}/web/intake/bindings`, () => HttpResponse.json({ bindings: [] })),
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/sessions`, () =>
        HttpResponse.json({ sessions: [] }),
      ),
      http.get(`${TEST_BASE_URL}/web/intake/config`, async () => {
        await configGate.promise;
        return HttpResponse.json({
          config: {
            github: { enabled: false, sourceIds: null },
            linear: {
              enabled: true,
              sourceIds: ['linear-project-1'],
              repositoryByLinearProject: { 'linear-project-1': 'acme/other' },
            },
          },
        });
      }),
    );
    const { client } = renderWorkBoard();
    const card = await screen.findByTestId('work-item-card');
    const planning = screen.getByTestId('board-column-planning');
    const dataTransfer = createDataTransfer();

    fireEvent.dragStart(card, { dataTransfer });
    fireEvent.dragOver(planning, { dataTransfer });
    fireEvent.drop(planning, { dataTransfer });
    configGate.resolve();

    await waitFor(() => expect(transitionRequests).toEqual([ITEM_ID]));
    transitionGate.resolve();
    await waitForMutationsIdle(client);
  });

  it('creates a manual work item in the selected active column', async () => {
    stubBoardEndpoints();
    let created = false;
    let stage = 'intake';
    let revision = 1;
    let createRequest: unknown;
    let transitionRequest: unknown;
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({
          workItems: created ? [workItem, { ...manualWorkItem, stages: [stage], revision }] : [workItem],
        }),
      ),
      http.post(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, async ({ request }) => {
        createRequest = await request.json();
        created = true;
        return HttpResponse.json({ workItem: manualWorkItem });
      }),
      http.post(
        `${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${manualWorkItem.id}/transition`,
        async ({ request }) => {
          transitionRequest = await request.json();
          stage = 'planning';
          revision = 2;
          return HttpResponse.json({
            result: {
              status: 'accepted',
              transitionId: 'transition-manual-1',
              itemId: manualWorkItem.id,
              revision,
              stage,
              decisions: [],
            },
          });
        },
      ),
    );
    const user = userEvent.setup();
    renderWorkBoard();

    const planningColumn = await screen.findByTestId('board-column-planning');
    await waitFor(() => expect(within(planningColumn).queryByRole('status')).not.toBeInTheDocument());

    for (const label of ['Intake', 'Triage', 'Planning', 'Building', 'Review']) {
      expect(screen.getByRole('button', { name: `Create work item in ${label}` })).toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'Create work item in Done' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create work item in Canceled' })).not.toBeInTheDocument();

    const getPlanningTrigger = () => screen.getByRole('button', { name: 'Create work item in Planning' });
    await user.click(getPlanningTrigger());
    const composer = await within(planningColumn).findByRole('form', { name: 'New work item in Planning' });
    expect(planningColumn).toHaveAccessibleName('Planning');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(composer).getByText('Manual')).toBeInTheDocument();
    expect(within(composer).getByText('new')).toBeInTheDocument();
    expect(within(composer).getByRole('textbox', { name: 'Work item title' })).toHaveFocus();

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: 'New work item in Planning' })).not.toBeInTheDocument(),
    );
    expect(getPlanningTrigger()).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => expect(getPlanningTrigger()).toHaveFocus());

    await user.click(getPlanningTrigger());
    const canceledComposer = await within(planningColumn).findByRole('form', { name: 'New work item in Planning' });
    await user.click(within(canceledComposer).getByRole('button', { name: 'Cancel new work item' }));
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: 'New work item in Planning' })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(getPlanningTrigger()).toHaveFocus());

    await user.click(getPlanningTrigger());
    const submittedComposer = await within(planningColumn).findByRole('form', {
      name: 'New work item in Planning',
    });
    const titleInput = within(submittedComposer).getByRole('textbox', { name: 'Work item title' });
    await user.type(titleInput, 'Plan onboarding');
    await user.click(within(submittedComposer).getByRole('button', { name: 'Add work item to Planning' }));

    await waitFor(() => expect(createRequest).toEqual({ title: 'Plan onboarding', board: 'work' }));
    await waitFor(() =>
      expect(transitionRequest).toEqual(
        expect.objectContaining({
          board: 'work',
          stage: 'planning',
          expectedRevision: 1,
          cause: 'manual_creation',
        }),
      ),
    );
    expect(await within(planningColumn).findByText('Plan onboarding')).toBeInTheDocument();
    await waitFor(() => expect(getPlanningTrigger()).toHaveFocus());
  });

  it('keeps transition errors inline and retries the same manual work item', async () => {
    stubBoardEndpoints();
    let created = false;
    let title = manualWorkItem.title;
    let stage = 'intake';
    let revision = 1;
    let createRequests = 0;
    const updateRequests: unknown[] = [];
    const transitionRequests: unknown[] = [];
    server.use(
      http.get(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () =>
        HttpResponse.json({
          workItems: created ? [workItem, { ...manualWorkItem, title, stages: [stage], revision }] : [workItem],
        }),
      ),
      http.post(`${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items`, () => {
        createRequests += 1;
        created = true;
        return HttpResponse.json({ workItem: manualWorkItem });
      }),
      http.patch(`${TEST_BASE_URL}/web/factory/work-items/${manualWorkItem.id}`, async ({ request }) => {
        updateRequests.push(await request.json());
        title = 'Plan onboarding v2';
        revision = 2;
        return HttpResponse.json({ workItem: { ...manualWorkItem, title, stages: [stage], revision } });
      }),
      http.post(
        `${TEST_BASE_URL}/web/factory/projects/${FACTORY_ID}/work-items/${manualWorkItem.id}/transition`,
        async ({ request }) => {
          transitionRequests.push(await request.json());
          if (transitionRequests.length === 1) {
            return HttpResponse.json(
              {
                result: {
                  status: 'rejected',
                  code: 'planning_blocked',
                  reason: 'Planning needs approval',
                },
              },
              { status: 422 },
            );
          }

          stage = 'planning';
          revision = 3;
          return HttpResponse.json({
            result: {
              status: 'accepted',
              transitionId: 'transition-manual-2',
              itemId: manualWorkItem.id,
              revision,
              stage,
              decisions: [],
            },
          });
        },
      ),
    );
    const user = userEvent.setup();
    renderWorkBoard();

    const planningColumn = await screen.findByTestId('board-column-planning');
    await waitFor(() => expect(within(planningColumn).queryByRole('status')).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Create work item in Planning' }));
    const composer = await within(planningColumn).findByRole('form', { name: 'New work item in Planning' });
    const titleInput = within(composer).getByRole('textbox', { name: 'Work item title' });
    await user.type(titleInput, manualWorkItem.title);
    await user.click(within(composer).getByRole('button', { name: 'Add work item to Planning' }));

    expect(await within(composer).findByRole('alert')).toHaveTextContent('Planning needs approval');
    const retryComposer = screen.getByRole('form', { name: 'New work item in Planning' });
    const retryTitleInput = within(retryComposer).getByRole('textbox', { name: 'Work item title' });
    expect(retryTitleInput).toHaveValue(manualWorkItem.title);
    await waitFor(() => expect(retryTitleInput).toHaveFocus());
    expect(createRequests).toBe(1);
    expect(transitionRequests).toHaveLength(1);
    expect(
      await within(screen.getByTestId('board-column-intake')).findByText(manualWorkItem.title),
    ).toBeInTheDocument();

    await user.clear(retryTitleInput);
    await user.type(retryTitleInput, 'Plan onboarding v2');
    await user.click(within(retryComposer).getByRole('button', { name: 'Add work item to Planning' }));

    await waitFor(() => expect(updateRequests).toEqual([{ title: 'Plan onboarding v2' }]));
    await waitFor(() =>
      expect(transitionRequests).toEqual([
        expect.objectContaining({ expectedRevision: 1, cause: 'manual_creation' }),
        expect.objectContaining({ expectedRevision: 2, cause: 'manual_creation' }),
      ]),
    );
    expect(createRequests).toBe(1);
    expect(await within(planningColumn).findByText('Plan onboarding v2')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create work item in Planning' })).toHaveFocus());
  });
});
