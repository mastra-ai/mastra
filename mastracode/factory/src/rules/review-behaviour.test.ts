import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../integrations/github/acceptance-labels.js', () => ({
  resolveRepository: vi.fn(async () => ({ installationId: 9, slug: 'acme/app' })),
}));

import { DispatcherBoardEngine } from '../board-engine/engine.js';
import { createBoardRegistry } from '../boards/index.js';
import type { BoardRegistry } from '../boards/index.js';
import { storedOutcomeCounts } from '../boards/phase-outcomes.js';
import { selfReviewWorkBoard } from '../boards/test-utils.js';
import { createGithubReviewStatusReporter } from '../integrations/github/review-status-reporter.js';
import { workItemStarters } from '../routes/work-item-starters.js';
import { phaseToolRefusal } from '../session/self-review-gate.js';
import type { Card, FactoryRunBindingRecord, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests, finishQueuedRunsForTests } from '../storage/test-utils.js';
import { applyPhaseOutcome } from './phase-outcome-move.js';
import { openChangeRequestWith } from './self-review-tool.js';
import { ingestToolResult } from './test-utils.js';
import { createFactoryOutcomeTools } from './tools.js';
import { FactoryTransitionService } from './transition-service.js';

/*
 * Work's review loop as a person sees it: where a review run leaves the card, when a change
 * request may open, what the Work page counts and what the pull request's status comment says.
 * These pin the behaviour reviews keep when they move from the verdict tool onto board outcomes:
 * only `reviewRunReports` (how a review run ends) changes with that switch, never an assertion.
 */

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const HEAD = 'a'.repeat(40);
const PUSHED = 'b'.repeat(40);

type ExecutableTool = { execute: (input: unknown, context: unknown) => Promise<unknown> };
type Verdict = 'approve' | 'request changes';
/** Rounds of requested changes the self-review skill allows before it parks the card. */
const ROUND_LIMIT = 3;

function requestContext() {
  const context = new RequestContext();
  context.set('user', { workosId: 'user-1', organizationId: 'org-1' });
  context.set('controller', {
    resourceId: 'resource-1',
    threadId: 'thread-1',
    sessionId: 'resource-1',
    session: { id: 'session-1', ownerId: 'code', modeId: 'build' },
    getState: () => ({ factoryProjectId: PROJECT_ID }),
  });
  return context;
}

/** Work as projects stored it with its self-review phase (`review`), which other boards may declare too. */
const selfReviewBoards = (): BoardRegistry => new Map([['work', selfReviewWorkBoard]]);

/** A card in `stage` worked by a bound review run. */
async function reviewedCard(
  storage: WorkItemsStorage,
  options: {
    source: 'issue' | 'pull-request';
    stage: string;
    metadata?: Record<string, unknown>;
    /** The pull request Factory opened for an issue card, attached to it. */
    pullRequest?: number;
    /** That pull request's head branch, when someone other than the card's sessions opened it. */
    pullRequestBranch?: string;
  },
) {
  const prepared = await storage.prepareRunStart({
    orgId: 'org-1',
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    workItem: {
      input: {
        board: 'work',
        externalSource: { integrationId: 'github', type: options.source, externalId: `github-${options.source}:1` },
        title: 'Factory item',
        stages: ['intake'],
        sessions: {},
        // A pull request card carries its number, as GitHub sync stores it.
        metadata: { authorTrusted: true, ...(options.source === 'pull-request' ? { githubPullRequestNumber: 1 } : {}) },
      },
    },
    role: 'review',
    session: { sessionId: 'resource-1', branch: 'factory/item', threadId: 'thread-1' },
    resourceId: 'resource-1',
    kickoffKey: 'kickoff-1',
    kickoffMessage: null,
  });
  if (options.pullRequest !== undefined) {
    await storage.attachSource({
      orgId: 'org-1',
      id: prepared.item.id,
      source: { integrationId: 'github', type: 'pull-request', externalId: `github-pr:${options.pullRequest}` },
      metadata: {
        state: 'open',
        number: options.pullRequest,
        githubPullRequestNumber: options.pullRequest,
        ...(options.pullRequestBranch !== undefined ? { headBranch: options.pullRequestBranch } : {}),
      },
    });
  }
  await storage.update({
    orgId: 'org-1',
    id: prepared.item.id,
    userId: 'user-1',
    patch: {
      stages: [options.stage],
      metadata: {
        authorTrusted: true,
        ...(options.source === 'pull-request' ? { githubPullRequestNumber: 1 } : {}),
        ...options.metadata,
      },
    },
  });
  return { id: prepared.item.id, binding: prepared.binding as FactoryRunBindingRecord };
}

/** How a review run ends: the reviewer's call recording what it found on `head`. */
async function reviewRunReports(
  storage: WorkItemsStorage,
  boards: BoardRegistry,
  verdict: Verdict,
  head: string = HEAD,
): Promise<void> {
  const context = requestContext();
  const tools = await createFactoryOutcomeTools({ requestContext: context, storage, boards });
  const [card] = (await storage.list({ orgId: 'org-1', factoryProjectId: PROJECT_ID })) as Card[];
  const stage = card!.stages[0]!;
  // As the self-review skill does: the third requested change in a row parks the card for a person.
  const requested = storedOutcomeCounts(card!.metadata)?.[stage]?.['request-changes'] ?? 0;
  const park = stage === 'review' && requested >= ROUND_LIMIT - 1;
  const toolCallId = `call-${Math.random()}`;
  const execution = { requestContext: context, agent: { toolCallId } };
  const phase = boards.get(card!.board ?? 'work')!.phases[stage];
  if (phase?.kind === 'working' && phase.exitTool?.id === 'factory_self_review') {
    // Self-review ends with its exit tool, which names the outcome: changes requested, or parked.
    expect(verdict).not.toBe('approve');
    const result = await (tools.factory_self_review as ExecutableTool).execute(
      { outcome: park ? 'park' : 'request-changes', headSha: head, reason: `Result: ${verdict}` },
      execution,
    );
    await ingestToolResult({
      storage,
      boards,
      requestContext: context,
      toolCallId,
      toolName: 'factory_self_review',
      result,
    });
    return;
  }
  const outcome = verdict === 'approve' ? 'approve' : park ? 'park' : 'request-changes';
  const result = await (tools.factory_report_outcome as ExecutableTool).execute(
    { outcome, reason: `Result: ${verdict}`, headSha: head },
    execution,
  );
  expect(result).not.toHaveProperty('error');
}

function engineFor(storage: WorkItemsStorage, boards: BoardRegistry) {
  const transitionService = new FactoryTransitionService({ storage, configVersion: 'rules-v1', boards });
  return new DispatcherBoardEngine({ transitionService, workItems: storage, boards });
}

/** The review run ends; Factory moves the card as the run's outcome says. */
async function runEnds(storage: WorkItemsStorage, boards: BoardRegistry, binding: FactoryRunBindingRecord) {
  await applyPhaseOutcome({ storage, boards, boardEngine: engineFor(storage, boards) }, binding);
}

async function phaseOf(storage: WorkItemsStorage, id: string) {
  return (await storage.get({ orgId: 'org-1', id }))!.stages;
}

/** The planner's and builder's runs end and their outcomes bring the card back to self-review. */
async function builderHandsBack(storage: WorkItemsStorage, id: string) {
  await finishQueuedRunsForTests(storage);
  await storage.update({ orgId: 'org-1', id, userId: 'agent:builder', patch: { stages: ['review'] } });
}

/** A person moves the card on the board. */
async function personMoves(storage: WorkItemsStorage, boards: BoardRegistry, id: string, stage: string) {
  await finishQueuedRunsForTests(storage);
  const card = (await storage.get({ orgId: 'org-1', id }))!;
  const result = await engineFor(storage, boards).requestMove({
    orgId: 'org-1',
    factoryProjectId: PROJECT_ID,
    workItemId: id,
    board: 'work',
    stage,
    expectedRevision: card.revision,
    actor: { type: 'human', id: 'user-1' },
    ingress: { type: 'human', identity: `human:user-1:${stage}:${card.revision}` },
    cause: 'test',
  });
  expect(result).toMatchObject({ status: 'accepted' });
}

/**
 * Whether the bound session may open the card's change request from the card's phase now: by
 * calling the tool itself, or through factory_self_review's approval.
 */
async function mayOpen(storage: WorkItemsStorage, boards: BoardRegistry, throughSelfReview = false) {
  const check = () =>
    phaseToolRefusal({
      requestContext: requestContext(),
      workItems: storage,
      boards,
      tool: 'source_control_create_change_request',
      target: { slug: 'acme/app', ownRepository: true },
    });
  if (!throughSelfReview) return (await check()) === undefined;
  // The session's tool, refusing as the real one does, opened the way factory_self_review opens it.
  const tool = createTool({
    id: 'source_control_create_change_request',
    description: 'Opens the change request.',
    execute: async () => {
      const refusal = await check();
      if (refusal) throw new Error(refusal);
      return { id: 1, url: 'https://github.test/acme/app/pull/1' };
    },
  });
  return openChangeRequestWith(tool)(
    { title: 'Ship it', headSha: 'a'.repeat(40) },
    { requestContext: requestContext() },
  ).then(
    () => true,
    () => false,
  );
}

describe('Work self-review', () => {
  it('sends the card back to the builder when it requests changes, and keeps the change request closed', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const boards = selfReviewBoards();
    const { id, binding } = await reviewedCard(storage, { source: 'issue', stage: 'review' });

    await reviewRunReports(storage, boards, 'request changes');
    expect(await phaseOf(storage, id)).toEqual(['review']);

    await runEnds(storage, boards, binding);
    expect(await phaseOf(storage, id)).toEqual(['execute']);
    // Back with the builder, the change request stays closed: only self-review opens it.
    expect(await mayOpen(storage, boards)).toBe(false);
  });

  it('sends the card back to the builder even when someone else opened a pull request for its issue', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const boards = selfReviewBoards();
    const { id, binding } = await reviewedCard(storage, {
      source: 'issue',
      stage: 'review',
      pullRequest: 7,
      pullRequestBranch: 'fix/their-branch',
    });

    await reviewRunReports(storage, boards, 'request changes');
    await runEnds(storage, boards, binding);
    expect(await phaseOf(storage, id)).toEqual(['execute']);
  });

  it('opens the change request only from self-review, through factory_self_review', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const boards = selfReviewBoards();
    const { id } = await reviewedCard(storage, { source: 'issue', stage: 'review' });

    expect(await mayOpen(storage, boards)).toBe(false);
    expect(await mayOpen(storage, boards, true)).toBe(true);

    await storage.update({ orgId: 'org-1', id, userId: 'user-1', patch: { stages: ['execute'] } });
    expect(await mayOpen(storage, boards)).toBe(false);
  });

  it('parks the card in Intake on the third round of requested changes, and gives a person’s restart a full set of rounds', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const boards = selfReviewBoards();
    const { id, binding } = await reviewedCard(storage, { source: 'issue', stage: 'review' });

    for (const round of [1, 2]) {
      await reviewRunReports(storage, boards, 'request changes');
      await runEnds(storage, boards, binding);
      expect(await phaseOf(storage, id), `round ${round}`).toEqual(['execute']);
      await builderHandsBack(storage, id);
    }
    await reviewRunReports(storage, boards, 'request changes');
    await runEnds(storage, boards, binding);
    expect(await phaseOf(storage, id)).toEqual(['intake']);

    // A person picks the card up again; self-review gets three more rounds before parking again.
    await personMoves(storage, boards, id, 'planning');
    await builderHandsBack(storage, id);
    for (const round of [1, 2]) {
      await reviewRunReports(storage, boards, 'request changes');
      await runEnds(storage, boards, binding);
      expect(await phaseOf(storage, id), `restarted round ${round}`).toEqual(['execute']);
      await builderHandsBack(storage, id);
    }
    await reviewRunReports(storage, boards, 'request changes');
    await runEnds(storage, boards, binding);
    expect(await phaseOf(storage, id)).toEqual(['intake']);
  });
});

describe('Work pull request review', () => {
  it('sends the authoring card back to building when the review requests changes', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const boards = createBoardRegistry();
    const { id, binding } = await reviewedCard(storage, {
      source: 'issue',
      stage: 'pr-review',
      pullRequest: 7,
      metadata: { openPullRequestNumber: 7, pullRequestHeadSha: HEAD },
    });

    await reviewRunReports(storage, boards, 'request changes');
    expect(await phaseOf(storage, id)).toEqual(['pr-review']);
    await runEnds(storage, boards, binding);
    expect(await phaseOf(storage, id)).toEqual(['execute']);
  });

  it('keeps the card in review when it requests changes on a pull request someone else opened for the issue', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const boards = createBoardRegistry();
    const { id, binding } = await reviewedCard(storage, {
      source: 'issue',
      stage: 'pr-review',
      pullRequest: 7,
      pullRequestBranch: 'fix/their-branch',
      metadata: { pullRequestHeadSha: HEAD },
    });

    await reviewRunReports(storage, boards, 'request changes');
    await runEnds(storage, boards, binding);
    // Nobody on the card can push to that branch: the card waits in review for its author's next push.
    expect(await phaseOf(storage, id)).toEqual(['pr-review']);
  });

  it('counts a Factory pull request with requested changes on the Work page until a new push', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const boards = createBoardRegistry();
    const { id } = await reviewedCard(storage, {
      source: 'pull-request',
      stage: 'pr-review',
      metadata: { factoryAuthored: true, pullRequestHeadSha: HEAD },
    });
    const starters = async () =>
      workItemStarters({
        board: boards.get('work'),
        cards: [(await storage.get({ orgId: 'org-1', id })) as Card],
        failedCardIds: new Set(),
        now: Date.now(),
      }).changesRequested;

    await reviewRunReports(storage, boards, 'approve');
    expect(await starters()).toBe(0);
    await reviewRunReports(storage, boards, 'request changes');
    expect(await starters()).toBe(1);

    // The author pushes a fix: the review no longer speaks for the pull request.
    const card = (await storage.get({ orgId: 'org-1', id }))!;
    await storage.update({
      orgId: 'org-1',
      id,
      userId: 'github',
      patch: { metadata: { ...card.metadata, pullRequestHeadSha: PUSHED } },
    });
    expect(await starters()).toBe(0);
  });

  it.each([
    ['approve', '### ✅ Review complete: approved'],
    ['request changes', '### 🔁 Review complete: changes requested'],
  ] as const)(
    'reports a %s review in the pull request status comment, naming the reviewed commit',
    async (verdict, title) => {
      const storage = (await createFactoryStorageForTests()).workItems;
      const boards = createBoardRegistry();
      const { id } = await reviewedCard(storage, {
        source: 'pull-request',
        stage: 'pr-review',
        metadata: { factoryAuthored: true, pullRequestHeadSha: HEAD },
      });
      const comments: Array<{ id: string; author: string; body: string; createdAt: string }> = [];
      const report = createGithubReviewStatusReporter({
        github: {
          versionControl: {
            listComments: async () => ({ comments: [...comments], nextCursor: null }),
            createComment: async ({ body }: { body: string }) => {
              const comment = { id: String(comments.length + 1), author: 'factory[bot]', body, createdAt: '' };
              comments.push(comment);
              return comment;
            },
            updateComment: async ({ commentId, body }: { commentId: string; body: string }) => {
              const comment = comments.find(entry => entry.id === commentId)!;
              comment.body = body;
              return comment;
            },
            deleteComment: async () => {},
          } as never,
          isFactoryCommentAuthor: login => login === 'factory[bot]',
        },
        sourceControl: {} as never,
        workItems: {
          get: async () => {
            const card = (await storage.get({ orgId: 'org-1', id }))!;
            return {
              ...card,
              workItem: { ...card.workItem, metadata: { ...card.workItem.metadata, githubRepositoryId: 42 } },
            } as never;
          },
        },
        reviewerName: 'Shipyard',
        gifUrl: 'https://assets.test/reviewing.gif',
      });
      const run = {
        orgId: 'org-1',
        factoryProjectId: PROJECT_ID,
        workItemId: id,
        run: 'decision-1',
        requestedAt: new Date(Date.now() - 120_000),
        generation: 0,
        attempt: 1,
      };

      await report({ ...run, phase: 'reviewing', startedAt: new Date(Date.now() - 60_000) });
      await reviewRunReports(storage, boards, verdict, HEAD);
      await report({ ...run, phase: 'completed', endedAt: new Date() });

      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain(title);
      expect(comments[0]!.body).toContain(`Reviewed [\`aaaaaaa\`](https://github.com/acme/app/commit/${HEAD})`);
    },
  );
});
