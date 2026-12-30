import { RequestContext } from '@mastra/core/request-context';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../integrations/github/acceptance-labels.js', () => ({
  resolveRepository: vi.fn(async () => ({ installationId: 9, slug: 'acme/app' })),
}));

import { compileBoardDefinition } from '../boards/define-board.js';
import type { BoardRegistry } from '../boards/index.js';
import { changeRequestReview, settledOutcomeRecords, storedOutcomeRecords } from '../boards/phase-outcomes.js';
import { createGithubReviewStatusReporter } from '../integrations/github/review-status-reporter.js';
import { workItemStarters } from '../routes/work-item-starters.js';
import type { Card, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { exitOutcome } from './exit-result.js';
import { recordPhaseOutcome } from './outcome-writer.js';
import { ingestToolResult } from './test-utils.js';
import { createFactoryOutcomeTools } from './tools.js';

/*
 * A board of a project's own reviews change requests with outcomes it names itself: what Factory
 * shows about those reviews follows the outcome the review reported, not Work's keys.
 */

const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const HEAD = 'a'.repeat(40);
const PUSHED = 'b'.repeat(40);

const deliveryConfig = {
  id: 'delivery',
  name: 'Delivery',
  initialPhase: 'todo',
  phases: {
    todo: { name: 'To do', kind: 'resting', nextPhases: ['make'] },
    make: { name: 'Make', kind: 'working', runner: { context: 'work' }, nextPhases: ['qa', 'done'] },
    qa: {
      name: 'QA',
      kind: 'working',
      runner: { context: 'review' },
      nextPhases: ['make', 'done'],
      outcomes: [
        { key: 'fix', label: 'Needs fixes', to: 'make' },
        { key: 'ship', label: 'Ship it', to: 'done' },
      ],
    },
    done: { name: 'Done', kind: 'terminal', nextPhases: ['make'] },
  },
} satisfies Parameters<typeof compileBoardDefinition>[0];
const delivery = compileBoardDefinition(deliveryConfig);
const boards: BoardRegistry = new Map([['delivery', delivery]]);

type ExecutableTool = { execute: (input: unknown, context: unknown) => Promise<unknown> };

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

/** A Factory pull request in QA, worked by a bound review run; optionally tracked by the card that opened it. */
async function pullRequestInQa(storage: WorkItemsStorage, parentWorkItemId?: string) {
  const prepared = await storage.prepareRunStart({
    orgId: 'org-1',
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    workItem: {
      input: {
        board: 'delivery',
        externalSource: { integrationId: 'github', type: 'pull-request', externalId: 'github-pr:7' },
        title: 'Factory pull request',
        stages: ['todo'],
        sessions: {},
        metadata: { authorTrusted: true },
        ...(parentWorkItemId ? { parentWorkItemId } : {}),
      },
    },
    role: 'review',
    session: { sessionId: 'resource-1', branch: 'factory/item', threadId: 'thread-1' },
    resourceId: 'resource-1',
    kickoffKey: 'kickoff-1',
    kickoffMessage: null,
  });
  await storage.update({
    orgId: 'org-1',
    id: prepared.item.id,
    userId: 'user-1',
    patch: {
      stages: ['qa'],
      metadata: { authorTrusted: true, factoryAuthored: true, githubPullRequestNumber: 7, pullRequestHeadSha: HEAD },
    },
  });
  return prepared.item.id;
}

/** QA's run ends its review with one of the board's outcomes, naming the head it reviewed. */
async function qaReports(storage: WorkItemsStorage, outcome: 'fix' | 'ship') {
  const context = requestContext();
  const tools = await createFactoryOutcomeTools({ requestContext: context, storage, boards });
  const reviewed = (await storage.list({ orgId: 'org-1', factoryProjectId: PROJECT_ID })).find(
    item => item.stages[0] === 'qa',
  );
  const result = await (tools.factory_report_outcome as ExecutableTool).execute(
    { outcome, reason: `QA says ${outcome}.`, headSha: reviewed?.metadata?.pullRequestHeadSha },
    { requestContext: context, agent: { toolCallId: `call-${Math.random()}` } },
  );
  expect(result).toMatchObject({ status: 'reported' });
}

const card = async (storage: WorkItemsStorage, id: string) => (await storage.get({ orgId: 'org-1', id })) as Card;

describe('reviews a board ends with its own outcomes', () => {
  it('counts a pull request QA sent back on the Work page until a new push', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const id = await pullRequestInQa(storage);
    const changesRequested = async () =>
      workItemStarters({ board: delivery, cards: [await card(storage, id)], failedCardIds: new Set(), now: Date.now() })
        .changesRequested;

    await qaReports(storage, 'ship');
    expect(await changesRequested()).toBe(0);
    await qaReports(storage, 'fix');
    expect(await changesRequested()).toBe(1);

    const current = await card(storage, id);
    await storage.update({
      orgId: 'org-1',
      id,
      userId: 'github',
      patch: { metadata: { ...current.metadata, pullRequestHeadSha: PUSHED } },
    });
    expect(await changesRequested()).toBe(0);
  });

  it.each([
    ['fix', '### 🔁 Review complete: needs fixes'],
    ['ship', '### ✅ Review complete: ship it'],
  ] as const)('titles the status comment with the %s outcome and names the reviewed commit', async (outcome, title) => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const id = await pullRequestInQa(storage);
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
          const current = await card(storage, id);
          return {
            ...current,
            workItem: { ...current.workItem, metadata: { githubRepositoryId: 42, githubPullRequestNumber: 7 } },
          } as never;
        },
      },
      reviewerName: 'Shipyard',
      animation: { url: 'https://assets.test/reviewing.gif', width: 204 },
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
    await qaReports(storage, outcome);
    await report({ ...run, phase: 'completed', endedAt: new Date() });

    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain(title);
    expect(comments[0]!.body).toContain(`Reviewed [\`aaaaaaa\`](https://github.com/acme/app/commit/${HEAD})`);
  });

  it('copies the review onto the card that opened the pull request, and a merge settles it', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const parent = (
      await storage.upsert({
        orgId: 'org-1',
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        input: {
          board: 'delivery',
          externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
          title: 'Ship the feature',
          stages: ['make'],
          sessions: {},
          metadata: { openPullRequestNumber: 7 },
        },
      })
    ).item;
    await pullRequestInQa(storage, parent.id);

    await qaReports(storage, 'fix');

    const tracked = await card(storage, parent.id);
    expect(changeRequestReview(tracked.metadata, { number: 7 })).toMatchObject({
      label: 'Needs fixes',
      sentBack: true,
      headSha: HEAD,
      changeRequestNumber: 7,
    });
    // A review of another pull request on the card doesn't speak for this one.
    expect(changeRequestReview(tracked.metadata, { number: 8 })).toBeUndefined();

    const settled = settledOutcomeRecords(tracked.metadata, 7);
    expect(settled).toEqual({});
    expect(changeRequestReview({ outcomeRecords: settled }, { number: 7 })).toBeUndefined();
    expect(settledOutcomeRecords(tracked.metadata, 8)).toBeUndefined();
  });
});

describe('a review an exit tool reports', () => {
  it('copies onto the authoring card once its result is read again, after the copy failed', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const parent = (
      await storage.upsert({
        orgId: 'org-1',
        userId: 'user-1',
        factoryProjectId: PROJECT_ID,
        input: {
          board: 'delivery',
          externalSource: { integrationId: 'github', type: 'issue', externalId: 'github-issue:1' },
          title: 'Ship the feature',
          stages: ['make'],
          sessions: {},
          metadata: { openPullRequestNumber: 7 },
        },
      })
    ).item;
    await pullRequestInQa(storage, parent.id);
    let failParent = true;
    // The review is recorded on the pull request's card, then the copy onto the parent fails once.
    const flaky = new Proxy(storage, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key !== 'update') return typeof value === 'function' ? value.bind(target) : value;
        return async (args: Parameters<typeof storage.update>[0]) => {
          if (args.id === parent.id && failParent) {
            failParent = false;
            throw new Error('storage unavailable');
          }
          return target.update(args);
        };
      },
    });
    const checked: BoardRegistry = new Map([
      [
        'delivery',
        compileBoardDefinition({
          ...deliveryConfig,
          phases: { ...deliveryConfig.phases, qa: { ...deliveryConfig.phases.qa, exitTool: 'qa_check' } },
        }),
      ],
    ]);
    const read = () =>
      ingestToolResult({
        storage: flaky,
        boards: checked,
        requestContext: requestContext(),
        toolCallId: 'qa-call',
        toolName: 'qa_check',
        result: exitOutcome({ outcome: 'fix', reason: 'Needs fixes.', headSha: HEAD }),
      });

    await expect(read()).rejects.toThrow('storage unavailable');
    expect(changeRequestReview((await card(storage, parent.id)).metadata, { number: 7 })).toBeUndefined();

    await read();
    expect(changeRequestReview((await card(storage, parent.id)).metadata, { number: 7 })).toMatchObject({
      label: 'Needs fixes',
      headSha: HEAD,
      changeRequestNumber: 7,
    });
  });
});

describe('the commit an outcome records', () => {
  it('is only ever the head a review names, never one synced while it ran, and the synced head for other phases', async () => {
    const storage = (await createFactoryStorageForTests()).workItems;
    const id = await pullRequestInQa(storage);
    const binding = (await storage.findActiveRunBindingByThread({
      orgId: 'org-1',
      threadId: 'thread-1',
      resourceId: 'resource-1',
      sessionId: 'resource-1',
    }))!;
    // A push lands while QA reviews HEAD, and its result names no head.
    const pushed = await card(storage, id);
    await storage.update({
      orgId: 'org-1',
      id,
      userId: 'github',
      patch: { metadata: { ...pushed.metadata, pullRequestHeadSha: PUSHED } },
    });
    const record = (stage: 'qa' | 'make', item: Card) =>
      recordPhaseOutcome({
        storage,
        binding,
        item,
        board: delivery,
        stage,
        outcome:
          stage === 'qa' ? { key: 'ship', label: 'Ship it', to: 'done' } : { key: 'done', label: 'Done', to: 'done' },
        reason: 'Looks good.',
        exit: { tool: 'qa_check', toolCallId: `call-${stage}` },
      });
    expect(await record('qa', await card(storage, id))).not.toHaveProperty('headSha');

    await storage.update({ orgId: 'org-1', id, userId: 'user-1', patch: { stages: ['make'] } });
    expect(await record('make', await card(storage, id))).toMatchObject({ headSha: PUSHED });
  });
});

describe('the latest review of a change request', () => {
  const record = (at: string, extra: Record<string, unknown> = {}) => ({
    outcome: 'fix',
    label: 'Needs fixes',
    to: 'make',
    reason: 'QA says fix.',
    at,
    context: 'review',
    sentBack: true,
    headSha: PUSHED,
    changeRequestNumber: 7,
    ...extra,
  });

  it('is the newer of a recorded outcome and a verdict from before reviews ended with outcomes', () => {
    const legacy = {
      reviewVerdict: 'approve',
      reviewedHeadSha: HEAD.toUpperCase(),
      reviewedAt: '2030-01-01T00:00:00.000Z',
      reviewedPullRequestNumber: 7,
    };

    expect(changeRequestReview(legacy, { number: 7 })).toEqual({
      label: 'approve',
      verdict: true,
      sentBack: false,
      headSha: HEAD,
      at: '2030-01-01T00:00:00.000Z',
      changeRequestNumber: 7,
    });
    expect(
      changeRequestReview({ ...legacy, outcomeRecords: { qa: record('2030-01-02T00:00:00.000Z') } }, { number: 7 }),
    ).toMatchObject({ label: 'Needs fixes', sentBack: true, headSha: PUSHED });
    expect(
      changeRequestReview({ ...legacy, outcomeRecords: { qa: record('2029-12-31T00:00:00.000Z') } }, { number: 7 }),
    ).toMatchObject({ label: 'approve', verdict: true });
  });

  it('is never an outcome a phase that does not review reported, nor one on no change request', () => {
    const metadata = {
      outcomeRecords: {
        make: record('2030-01-02T00:00:00.000Z', { context: 'work', sentBack: false }),
        qa: record('2030-01-01T00:00:00.000Z', { changeRequestNumber: undefined }),
      },
    };

    expect(Object.keys(storedOutcomeRecords(metadata))).toEqual(['make', 'qa']);
    expect(changeRequestReview(metadata, { number: 7 })).toBeUndefined();
  });
});
