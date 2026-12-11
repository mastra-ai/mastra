import {
  pullRequestSourceNumber,
  reviewedPullRequest,
  workingPullRequest,
  workItemBranch,
} from '@internal/factory-contract';

import type { WorkItemSourceRow } from '@internal/factory-contract';
import { describe, expect, it } from 'vitest';
import type { Card } from '../storage/domains/work-items/base.js';
import { createProviderWorkItemForTests } from '../storage/test-utils.js';
import { defineBoard } from './define-board.js';
import { boardRegistryOf, createBoardRegistry } from './registry.js';
import {
  authoringPhase,
  awaitsAcceptance,
  boardForWorkItem,
  boundChangeRequestNumber,
  cardOwnsBranch,
  changeRequestAuthorContext,
  isTerminalWorkItem,
  pullRequestReviewPhase,
  closingPhases,
  resolveBoardToolRule,
  resolvePhaseSemantics,
  reviewedChangeRequest,
  selfReviewPhase,
  triagePhase,
  workItemPhaseSemantics,
  withPullRequestLoop,
} from './semantics.js';
import { createTestBoard } from './test-utils.js';
import { workBoard } from './work.js';

describe('boardForWorkItem', () => {
  it('prefers the persisted board', () => {
    expect(boardForWorkItem({ board: 'release', externalSource: null })).toBe('release');
    expect(
      boardForWorkItem({
        board: 'release',
        externalSource: { integrationId: 'github', type: 'pull-request', externalId: '1' },
      }),
    ).toBe('release');
  });

  it('puts every row without a board on Work, pull requests included', () => {
    expect(
      boardForWorkItem({
        board: null,
        externalSource: { integrationId: 'github', type: 'pull-request', externalId: '1' },
      }),
    ).toBe('work');
    expect(boardForWorkItem({ board: null, externalSource: null })).toBe('work');
  });
});

describe('resolvePhaseSemantics', () => {
  const boards = createBoardRegistry({ boards: [createTestBoard()] });

  it('reads kind and role from the installed board', () => {
    expect(resolvePhaseSemantics(boards, 'release', 'queued')).toEqual({ kind: 'resting' });
    expect(resolvePhaseSemantics(boards, 'release', 'shipping')).toEqual({ kind: 'working', role: 'release' });
    expect(resolvePhaseSemantics(boards, 'release', 'shipped')).toEqual({ kind: 'terminal' });
    expect(resolvePhaseSemantics(boards, 'work', 'planning')).toEqual({ kind: 'working', role: 'work' });
    expect(resolvePhaseSemantics(boards, 'work', 'done')).toEqual({ kind: 'terminal' });
  });

  it('returns undefined for uninstalled boards and undeclared phases instead of guessing by name', () => {
    expect(resolvePhaseSemantics(boards, 'missing', 'done')).toBeUndefined();
    expect(resolvePhaseSemantics(boards, 'release', 'done')).toBeUndefined();
    expect(resolvePhaseSemantics(boards, 'release', 'intake')).toBeUndefined();
    const only = boardRegistryOf([createTestBoard()]);
    expect(resolvePhaseSemantics(only, 'work', 'done')).toBeUndefined();
  });

  it('gives a board that reuses Work phase names its own declarations', () => {
    const board = defineBoard({
      id: 'bot',
      title: 'Bot',
      initialPhase: 'intake',
      phases: {
        intake: { title: 'Intake', kind: 'resting', next: 'done' },
        done: { title: 'Done', kind: 'working', role: 'bot', next: 'intake' },
      },
    });
    const registry = createBoardRegistry({ boards: [board] });
    expect(resolvePhaseSemantics(registry, 'bot', 'done')).toEqual({ kind: 'working', role: 'bot' });
    expect(resolvePhaseSemantics(registry, 'work', 'done')).toEqual({ kind: 'terminal' });
  });
});

describe('workItemPhaseSemantics', () => {
  const boards = createBoardRegistry({ boards: [createTestBoard()] });

  it('resolves through the item board and single stage', () => {
    expect(workItemPhaseSemantics(boards, { board: 'release', externalSource: null, stages: ['shipped'] })).toEqual({
      kind: 'terminal',
    });
    expect(
      workItemPhaseSemantics(boards, {
        board: null,
        externalSource: { integrationId: 'github', type: 'pull-request', externalId: '1' },
        stages: ['pr-review'],
      }),
    ).toEqual({ kind: 'working', role: 'review' });
  });

  it('is undefined for multi-stage rows', () => {
    expect(
      workItemPhaseSemantics(boards, { board: 'work', externalSource: null, stages: ['review', 'done'] }),
    ).toBeUndefined();
  });
});

describe("a board's loop phases", () => {
  it('keeps self-review on the phase ending with factory_self_review when an earlier review phase grants opening change requests too', () => {
    const board = (qaGrants: boolean, exit = 'factory_self_review') =>
      defineBoard({
        id: 'ship',
        name: 'Ship',
        initialPhase: 'inbox',
        phases: {
          inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['make'] },
          make: { name: 'Make', kind: 'working', runner: { context: 'work' }, nextPhases: ['qa'] },
          qa: {
            name: 'QA',
            kind: 'working',
            runner: { context: 'review' },
            nextPhases: ['self-review'],
            ...(qaGrants ? { tools: ['source_control_create_change_request'] } : {}),
          },
          'self-review': {
            name: 'Self-review',
            kind: 'working',
            runner: { context: 'review' },
            tools: ['source_control_create_change_request'],
            exitTool: exit === 'factory_self_review' ? { id: exit, autoApprove: true } : { id: exit, approved: 'ship' },
            outcomes: [
              { key: 'fix', label: 'Needs fixes', to: 'make' },
              { key: 'ship', label: 'Ship', to: 'shipped' },
            ],
            nextPhases: ['make', 'shipped'],
          },
          shipped: { name: 'Shipped', kind: 'terminal' },
        },
      });
    expect(selfReviewPhase(board(false))).toBe('self-review');
    expect(selfReviewPhase(board(true))).toBe('self-review');
    // A self-review that ends by opening the change request keeps the part too.
    expect(selfReviewPhase(board(true, 'source_control_create_change_request'))).toBe('self-review');
  });

  it('never takes a second pull request review phase for self-review', () => {
    const board = defineBoard({
      id: 'ship',
      name: 'Ship',
      initialPhase: 'inbox',
      phases: {
        inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['make'] },
        make: { name: 'Make', kind: 'working', runner: { context: 'work' }, nextPhases: ['pr'] },
        pr: {
          name: 'PR',
          kind: 'working',
          runner: { context: 'review' },
          outcomes: [{ key: 'approve', label: 'Approved', to: 'pr' }],
          nextPhases: ['recheck', 'shipped'],
        },
        recheck: {
          name: 'Recheck',
          kind: 'working',
          runner: { context: 'review' },
          outcomes: [{ key: 'approve', label: 'Approved', to: 'recheck' }],
          nextPhases: ['shipped'],
        },
        shipped: { name: 'Shipped', kind: 'terminal' },
      },
    });
    expect(pullRequestReviewPhase(board)).toBe('pr');
    expect(authoringPhase(board)).toBe('make');
    expect(selfReviewPhase(board)).toBeUndefined();
  });

  it('takes a review phase whose outcomes never keep the card as a step, not a pull request review', () => {
    const board = defineBoard({
      id: 'qa',
      name: 'QA',
      initialPhase: 'inbox',
      phases: {
        inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['make'] },
        make: { name: 'Make', kind: 'working', runner: { context: 'work' }, nextPhases: ['check'] },
        check: { name: 'Check', kind: 'working', runner: { context: 'review' }, nextPhases: ['make', 'shipped'] },
        shipped: { name: 'Shipped', kind: 'terminal' },
      },
    });
    expect(pullRequestReviewPhase(board)).toBeUndefined();
    expect(selfReviewPhase(board)).toBeUndefined();
  });

  it('marks no triage phase on a board that builds nothing', () => {
    const board = defineBoard({
      id: 'post',
      name: 'Post',
      initialPhase: 'inbox',
      phases: {
        inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['draft'] },
        draft: { name: 'Draft', kind: 'working', runner: { context: 'work' }, nextPhases: ['publish'] },
        publish: { name: 'Publish', kind: 'working', runner: { context: 'publish' }, nextPhases: ['done'] },
        done: { name: 'Done', kind: 'terminal' },
      },
    });
    expect(triagePhase(board)).toBeUndefined();
    expect(awaitsAcceptance(board, 'draft')).toBe(false);
    expect(awaitsAcceptance(board, 'inbox')).toBe(true);
  });
});

describe("a card's pull request loop", () => {
  const delivery = defineBoard({
    id: 'delivery',
    name: 'Delivery',
    initialPhase: 'todo',
    phases: {
      todo: { name: 'To do', kind: 'resting', nextPhases: ['spec', 'make'] },
      spec: { name: 'Spec', kind: 'working', runner: { context: 'dev' }, nextPhases: ['make'] },
      make: { name: 'Make', kind: 'working', runner: { context: 'dev' }, nextPhases: ['pr', 'done'] },
      pr: {
        name: 'PR',
        kind: 'working',
        runner: { context: 'review' },
        outcomes: [
          { key: 'fix', label: 'Needs fixes', to: 'make' },
          { key: 'ok', label: 'Looks good', to: 'pr' },
        ],
        nextPhases: ['make', 'done'],
      },
      done: { name: 'Done', kind: 'terminal' },
    },
  });
  const boards = createBoardRegistry({ boards: [delivery] });
  const session = (id: string) => ({ sessionId: id, threadId: id, branch: 'factory/x' });
  const card = (overrides: Partial<Pick<Card, 'metadata' | 'sessions' | 'stages' | 'stageHistory'>> = {}) => ({
    board: 'delivery',
    metadata: {},
    sessions: {},
    stages: ['pr'],
    stageHistory: [],
    ...overrides,
  });
  const visited = (...stages: string[]) => stages.map(stage => ({ stage, enteredAt: '2030-01-01', by: 'user-1' }));

  it("reads the board's own phases: where pull requests open from, are reviewed, and go back to", () => {
    expect(withPullRequestLoop(boards, card()).pullRequestLoop).toEqual({
      initialPhase: 'todo',
      pullRequestReview: 'pr',
      authorPhases: ['make'],
      sendBack: 'make',
      authorContext: 'dev',
    });
  });

  it('sends feedback to the context recorded as the change request author', () => {
    const recorded = card({ metadata: { changeRequestAuthorContext: 'dev' }, sessions: { review: session('r') } });
    expect(withPullRequestLoop(boards, recorded).pullRequestLoop?.authorContext).toBe('dev');
  });

  it('falls back to the most recently visited context outside review that holds a session, then to the authoring phase', () => {
    const sessions = { triage: session('t'), dev: session('d'), review: session('r') };
    const stored = { metadata: {}, sessions, stages: ['pr'], stageHistory: visited('todo', 'make', 'pr') };
    expect(changeRequestAuthorContext(delivery, stored)).toBe('dev');
    // A card whose history names no such phase still has its sessions outside review.
    expect(changeRequestAuthorContext(delivery, { ...stored, stageHistory: [] })).toBe('triage');
    // Only a review session: feedback goes to the context of the phase pull requests open from.
    expect(changeRequestAuthorContext(delivery, { ...stored, sessions: { review: session('r') } })).toBe('dev');
  });

  it('falls back to the phase that builds the work when self-review sits between it and the pull request review', () => {
    const checked = defineBoard({
      id: 'checked',
      name: 'Checked',
      initialPhase: 'todo',
      phases: {
        todo: { name: 'To do', kind: 'resting', nextPhases: ['make'] },
        make: { name: 'Make', kind: 'working', runner: { context: 'dev' }, nextPhases: ['self'] },
        self: {
          name: 'Self-review',
          kind: 'working',
          runner: { context: 'review' },
          tools: ['source_control_create_change_request'],
          outcomes: [
            { key: 'approve', label: 'Approved', to: 'self' },
            { key: 'fix', label: 'Needs fixes', to: 'make' },
          ],
          exitTool: { id: 'factory_self_review', approved: 'approve', refused: 'fix' },
          nextPhases: ['make', 'pr'],
        },
        pr: {
          name: 'PR',
          kind: 'working',
          runner: { context: 'review' },
          outcomes: [
            { key: 'fix', label: 'Needs fixes', to: 'make' },
            { key: 'ok', label: 'Looks good', to: 'pr' },
          ],
          nextPhases: ['make', 'done'],
        },
        done: { name: 'Done', kind: 'terminal' },
      },
    });
    const reviewOnly = { metadata: {}, sessions: { review: session('r') }, stages: ['self'], stageHistory: [] };

    expect(changeRequestAuthorContext(checked, reviewOnly)).toBe('dev');
  });
});

describe('the phases a board makes and sorts work in', () => {
  it('reads them from runner contexts and moves, not phase keys', () => {
    const board = defineBoard({
      id: 'pipeline',
      name: 'Pipeline',
      initialPhase: 'inbox',
      phases: {
        inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['sort'] },
        sort: { name: 'Sort', kind: 'working', runner: { context: 'sorter' }, nextPhases: ['spec'] },
        spec: { name: 'Spec', kind: 'working', runner: { context: 'dev' }, nextPhases: ['make'] },
        make: { name: 'Make', kind: 'working', runner: { context: 'dev' }, nextPhases: ['qa'] },
        qa: { name: 'QA', kind: 'working', runner: { context: 'review' }, nextPhases: ['make', 'done'] },
        done: { name: 'Done', kind: 'terminal' },
      },
    });
    expect(authoringPhase(board)).toBe('make');
    expect(triagePhase(board)).toBe('sort');
  });

  it('finds neither on a board that hands nothing to review', () => {
    const board = defineBoard({
      id: 'post',
      name: 'Post',
      initialPhase: 'inbox',
      phases: {
        inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['sort'] },
        sort: { name: 'Sort', kind: 'working', runner: { context: 'sorter' }, nextPhases: ['draft'] },
        draft: { name: 'Draft', kind: 'working', runner: { context: 'writer' }, nextPhases: ['done'] },
        done: { name: 'Done', kind: 'terminal' },
      },
    });
    expect(authoringPhase(board)).toBeUndefined();
    expect(triagePhase(board)).toBeUndefined();
  });
});

describe('resolveBoardToolRule', () => {
  it('resolves only from the installed board that declares the tool', () => {
    const onResult = () => undefined;
    const release = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { title: 'Queued', kind: 'resting', next: 'shipped' },
        shipped: { title: 'Shipped', kind: 'terminal' },
      },
      tools: { ship_it: { onResult } },
    });
    const boards = createBoardRegistry({ boards: [release] });
    expect(resolveBoardToolRule(boards, 'release', 'ship_it')).toBe(onResult);
    // Work declares no tool rules: Planning's exit tool moves the card instead.
    expect(resolveBoardToolRule(boards, 'work', 'factory_record_review_verdict')).toBeUndefined();
    expect(resolveBoardToolRule(boards, 'work', 'submit_plan')).toBeUndefined();
    expect(resolveBoardToolRule(boards, 'review', 'submit_plan')).toBeUndefined();
    expect(resolveBoardToolRule(boards, 'release', 'submit_plan')).toBeUndefined();
    expect(resolveBoardToolRule(boards, 'work', 'ship_it')).toBeUndefined();
    expect(resolveBoardToolRule(boards, 'missing', 'ship_it')).toBeUndefined();
    expect(resolveBoardToolRule(boardRegistryOf([]), 'work', 'submit_plan')).toBeUndefined();
  });
});

describe('isTerminalWorkItem', () => {
  const custom = createBoardRegistry({ boards: [createTestBoard()] });

  it("follows the installed board's phase kind", () => {
    expect(isTerminalWorkItem(custom, { board: 'release', externalSource: null, stages: ['shipped'] })).toBe(true);
    expect(isTerminalWorkItem(custom, { board: 'release', externalSource: null, stages: ['queued'] })).toBe(false);
    expect(isTerminalWorkItem(custom, { board: 'work', externalSource: null, stages: ['done'] })).toBe(true);
    expect(isTerminalWorkItem(custom, { board: 'work', externalSource: null, stages: ['intake'] })).toBe(false);
  });

  it('falls back to the built-in names only for Work and Review rows on uninstalled boards', () => {
    const none = boardRegistryOf([]);
    expect(isTerminalWorkItem(none, { board: 'work', externalSource: null, stages: ['done'] })).toBe(true);
    expect(isTerminalWorkItem(none, { board: null, externalSource: null, stages: ['canceled'] })).toBe(true);
    expect(isTerminalWorkItem(none, { board: 'ghost', externalSource: null, stages: ['done'] })).toBe(false);
    expect(isTerminalWorkItem(none, { board: 'work', externalSource: null, stages: ['done', 'intake'] })).toBe(false);
  });
});

describe('closingPhases', () => {
  const board = (terminals: string[]) =>
    defineBoard({
      id: 'release',
      name: 'Release',
      initialPhase: 'queued',
      phases: {
        queued: { name: 'Queued', kind: 'resting', nextPhases: terminals },
        ...Object.fromEntries(terminals.map(key => [key, { name: key, kind: 'terminal' as const }])),
      },
    } as never);

  it("reads the board's first terminal phase as completed and the next as canceled", () => {
    expect(closingPhases(workBoard)).toEqual({ completed: 'done', canceled: 'canceled' });
    expect(closingPhases(board(['shipped', 'dropped', 'archived']))).toEqual({
      completed: 'shipped',
      canceled: 'dropped',
    });
  });

  it('reads a single terminal phase as both', () => {
    expect(closingPhases(board(['shipped']))).toEqual({ completed: 'shipped', canceled: 'shipped' });
  });
});

describe('branch ownership', () => {
  const card = {
    id: 'item-0001',
    externalSource: { integrationId: 'github', type: 'issue' as const, externalId: '42' },
    workItem: { metadata: { number: 42 } },
  };
  const buildBranch = workItemBranch({ id: 'item-0001', source: 'github-issue', metadata: { number: 42 } });

  it("owns its build branch with no session, plus any session's branch, and nothing else", () => {
    expect(cardOwnsBranch({ ...card, sessions: {} }, buildBranch)).toBe(true);
    expect(cardOwnsBranch({ ...card, sessions: { work: { branch: 'legacy/42' } } }, 'legacy/42')).toBe(true);
    expect(cardOwnsBranch({ ...card, sessions: {} }, 'feature-42')).toBe(false);
    expect(cardOwnsBranch({ ...card, sessions: {} }, '')).toBe(false);
  });
});

describe('the number of an attached change request', () => {
  it("reads a GitLab merge request's iid from its facts, not from digits at the end of its key", () => {
    // GitLab keys are base64url JSON, so trailing digits are an accident of the encoding.
    const key = `gitlab-pr:${Buffer.from(JSON.stringify({ version: 1, host: 'gitlab.com', projectId: 7, mergeRequestIid: 17 })).toString('base64url')}`;
    const issue = createProviderWorkItemForTests({
      id: 'item-1',
      title: 'Fix it',
      source: { integrationId: 'gitlab', type: 'issue', externalId: 'gitlab-issue:42' },
      metadata: {},
    });
    const mergeRequest = createProviderWorkItemForTests({
      id: 'item-1',
      title: 'Fix it',
      source: { integrationId: 'gitlab', type: 'pull-request', externalId: key },
      metadata: { gitlabMergeRequestIid: 17, state: 'open' },
    }).sources[0]!;
    const attached = reviewedPullRequest({ workItem: { ...issue, sources: [...issue.sources, mergeRequest] } });

    expect(attached && pullRequestSourceNumber(attached)).toBe(17);
    expect(/(\d+)$/.exec(key)?.[1]).not.toBe('17');
  });

  it("reads a GitHub pull request card's number from its key when its facts don't carry one", () => {
    const card = (externalId: string, metadata: Record<string, unknown>) => ({
      source: 'github-pr',
      externalSource: { externalId },
      metadata: {},
      workItem: { metadata },
    });

    expect(reviewedChangeRequest(card('github-pr:34', {}))?.number).toBe(34);
    expect(reviewedChangeRequest(card('github-pr:34', { githubPullRequestNumber: 35 }))?.number).toBe(35);
    expect(reviewedChangeRequest({ ...card('gitlab-pr:abc12', {}), source: 'gitlab-pr' })?.number).toBeUndefined();
  });
});

describe("a card's working pull request", () => {
  const pr = (number: number, state: 'open' | 'closed' | 'merged') =>
    ({
      sourceType: 'pull-request',
      provider: 'github',
      externalId: `github-pr:${number}`,
      state,
      metadata: { githubPullRequestNumber: number },
    }) as unknown as WorkItemSourceRow;
  const card = (sources: WorkItemSourceRow[], metadata: Record<string, unknown> = {}) => ({
    metadata,
    workItem: { sources },
  });
  const outsider = (number: number) => ({ untrustedPullRequests: [`github:github-pr:${number}`] });
  const working = (item: ReturnType<typeof card>, except?: number) => {
    const source = workingPullRequest(item, except);
    return source && pullRequestSourceNumber(source);
  };

  type State = 'open' | 'closed' | 'merged';
  it.each<[string, Array<[number, State]>, Record<string, unknown>, number | undefined, number | undefined]>([
    [
      'the one the card points at',
      [
        [17, 'open'],
        [18, 'open'],
      ],
      { openPullRequestNumber: 18 },
      undefined,
      18,
    ],
    [
      'else the first trusted one linked',
      [
        [17, 'open'],
        [18, 'open'],
      ],
      {},
      undefined,
      17,
    ],
    [
      "never an outsider's on its own",
      [
        [17, 'open'],
        [18, 'open'],
      ],
      outsider(17),
      undefined,
      18,
    ],
    ["nothing when only an outsider's is linked", [[17, 'open']], outsider(17), undefined, undefined],
    ["an outsider's a person picked", [[17, 'open']], { ...outsider(17), openPullRequestNumber: 17 }, undefined, 17],
    [
      'the first trusted open one once the one pointed at closes unmerged',
      [
        [16, 'open'],
        [17, 'closed'],
        [18, 'open'],
      ],
      { ...outsider(16), openPullRequestNumber: 17 },
      undefined,
      18,
    ],
    [
      "nothing, rather than an outsider's, when the one pointed at closes unmerged",
      [
        [16, 'open'],
        [17, 'closed'],
      ],
      { ...outsider(16), openPullRequestNumber: 17 },
      undefined,
      undefined,
    ],
    [
      'a trusted open one over a merged one when the one pointed at closes unmerged',
      [
        [17, 'merged'],
        [18, 'closed'],
        [19, 'open'],
      ],
      { openPullRequestNumber: 18 },
      undefined,
      19,
    ],
    [
      'a trusted open one over a merged one',
      [
        [17, 'merged'],
        [18, 'open'],
      ],
      {},
      undefined,
      18,
    ],
    [
      'the merged one when no trusted one is open',
      [
        [17, 'merged'],
        [18, 'closed'],
      ],
      {},
      undefined,
      17,
    ],
    [
      'the merged one the card points at, so merging it finishes the card',
      [
        [17, 'merged'],
        [18, 'open'],
      ],
      { openPullRequestNumber: 17 },
      undefined,
      17,
    ],
    [
      'the next one when one is left out',
      [
        [17, 'open'],
        [18, 'open'],
      ],
      {},
      17,
      18,
    ],
  ])('is %s', (_case, sources, metadata, except, expected) => {
    expect(
      working(
        card(
          sources.map(([number, state]) => pr(number, state)),
          metadata,
        ),
        except,
      ),
    ).toBe(expected);
  });

  it('is what a review pass reviews', () => {
    expect(reviewedPullRequest(card([pr(17, 'open')], outsider(17)))).toBeUndefined();
    expect(reviewedPullRequest(card([pr(17, 'open')]))).toMatchObject({ externalId: 'github-pr:17' });
  });
});

describe('boundChangeRequestNumber', () => {
  const githubPullRequestCard = (externalId: string) =>
    ({
      board: 'work',
      stages: [],
      metadata: {},
      externalSource: { integrationId: 'github', type: 'pull-request', externalId },
      workItem: { metadata: {}, sources: [] },
    }) as unknown as Card;

  it('falls back to the digits ending a GitHub pull request key', () => {
    expect(boundChangeRequestNumber(createBoardRegistry(), githubPullRequestCard('github-pr:34'))).toBe('34');
    expect(boundChangeRequestNumber(createBoardRegistry(), githubPullRequestCard('github-pr:007'))).toBe('007');
    expect(boundChangeRequestNumber(createBoardRegistry(), githubPullRequestCard('github-pr:'))).toBeUndefined();
    expect(boundChangeRequestNumber(createBoardRegistry(), githubPullRequestCard('github-pr:12x'))).toBeUndefined();
  });

  it('reads the number in linear time on a pathological key', () => {
    const key = `${'0'.repeat(100_000)}x`;
    const started = performance.now();
    expect(boundChangeRequestNumber(createBoardRegistry(), githubPullRequestCard(key))).toBeUndefined();
    expect(boundChangeRequestNumber(createBoardRegistry(), githubPullRequestCard(`${key}5`))).toBe('5');
    expect(performance.now() - started).toBeLessThan(500);
  });
});
