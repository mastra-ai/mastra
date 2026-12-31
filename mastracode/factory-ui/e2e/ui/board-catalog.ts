import { workBoard as workBoardDefinition } from '@mastra/factory/boards';
import type { InstalledBoard } from '@mastra/factory/boards';
import { compileStoredBoard } from '@mastra/factory/boards/stored-board';
import { withReviewOutcomes, workSeedWithSelfReview } from '@mastra/factory/boards/work-migrations';
import { workSeedWithTriage } from '@mastra/factory/boards/work-seeds';

import type { BoardCatalogResponse, InstalledBoardInfo } from '../../src/api/types';

export const releaseBoard: InstalledBoardInfo = {
  id: 'release',
  title: 'Release Preview',
  initialPhase: 'queued',
  phases: [
    { id: 'queued', title: 'Queued', kind: 'resting', transitions: [{ outcome: null, to: 'preparing' }] },
    {
      id: 'preparing',
      title: 'Preparing',
      kind: 'working',
      role: 'release-preparer',
      transitions: [{ outcome: null, to: 'shipping' }],
    },
    {
      id: 'shipping',
      title: 'Shipping',
      kind: 'working',
      role: 'release-publisher',
      transitions: [{ outcome: null, to: 'shipped' }],
    },
    { id: 'shipped', title: 'Shipped', kind: 'terminal', transitions: [] },
  ],
};

const phase = (
  id: string,
  kind: 'resting' | 'working' | 'terminal',
  nextPhases: string[],
  context?: string,
): InstalledBoardInfo['phases'][number] => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  title: id.charAt(0).toUpperCase() + id.slice(1),
  kind,
  nextPhases,
  ...(context ? { context, role: context } : {}),
  transitions: nextPhases.map(to => ({ outcome: null, to })),
});

/** A board running the pull request loop under its own phase names, as the catalog sends it. */
export const shipBoard: InstalledBoardInfo = {
  id: 'ship',
  name: 'Ship',
  title: 'Ship',
  initialPhase: 'inbox',
  // Its loop parts come from the phases: Check alone may open a pull request, which approves it, so
  // Check is its self-review, and PR keeps a card it approves, so it reviews pull requests.
  phases: [
    phase('inbox', 'resting', ['think', 'make', 'pr', 'dropped']),
    phase('think', 'working', ['inbox', 'make', 'dropped'], 'triage'),
    {
      ...phase('make', 'working', ['check', 'pr', 'dropped'], 'work'),
    },
    {
      ...phase('check', 'working', ['make', 'pr', 'inbox'], 'review'),
      tools: ['source_control_create_change_request'],
      exitTool: { id: 'factory_self_review', autoApprove: true },
      outcomes: [
        { key: 'approve', label: 'Approve', to: 'pr' },
        { key: 'request-changes', label: 'Request changes', to: 'make' },
        { key: 'park', label: 'Park', to: 'inbox' },
      ],
    },
    {
      ...phase('pr', 'working', ['shipped', 'dropped', 'inbox'], 'review'),
      outcomes: [
        { key: 'approve', label: 'Approve', to: 'pr' },
        { key: 'request-changes', label: 'Request changes', to: 'make' },
      ],
    },
    phase('shipped', 'terminal', ['pr']),
    phase('dropped', 'terminal', ['inbox']),
  ],
};

/** An installed board as the catalog route sends it. */
export function catalogInfo(board: InstalledBoard, extra: Partial<InstalledBoardInfo> = {}): InstalledBoardInfo {
  return {
    id: board.id,
    name: board.name,
    title: board.name,
    ...(board.icon ? { icon: { ...board.icon } } : {}),
    initialPhase: board.initialPhase,
    phases: Object.entries(board.phases).map(([id, phase]) => ({
      id,
      name: phase.name,
      title: phase.name,
      ...(phase.icon ? { icon: { ...phase.icon } } : {}),
      kind: phase.kind,
      nextPhases: [...phase.nextPhases],
      ...(phase.kind === 'working'
        ? {
            context: phase.runner.context,
            role: phase.runner.context,
            ...(phase.runner.skill ? { skill: phase.runner.skill } : {}),
            ...(phase.runner.goal ? { goal: { ...phase.runner.goal } } : {}),
            ...(phase.outcomes?.length
              ? { outcomes: phase.outcomes.map(({ key, label, to }) => ({ key, label, to })) }
              : {}),
            ...(phase.tools ? { tools: [...phase.tools] } : {}),
          }
        : {}),
      transitions: (board.transitions[id] ?? []).map(({ outcome, to }) => ({ outcome, to })),
    })),
    ...extra,
  };
}

/**
 * The built-in Work board as the catalog route sends it for a project stored before new projects'
 * Work dropped Triage, read off the real seed: most projects hold this one.
 */
export const workBoardInfo: InstalledBoardInfo = catalogInfo(
  compileStoredBoard(migrated(workSeedWithTriage()), workBoardDefinition),
);

/** Work as a project created now holds it, read off the real declaration: no Triage. */
export const newProjectWorkBoardInfo: InstalledBoardInfo = catalogInfo(workBoardDefinition);

/**
 * Work as a project stored before Work dropped its self-review phase holds it: its row is its
 * board, so it keeps `review` between Building and PR review.
 */
export const selfReviewWorkBoardInfo: InstalledBoardInfo = catalogInfo(
  compileStoredBoard(migrated(workSeedWithSelfReview()), workBoardDefinition),
);

/** A stored Work seed as the server serves it once the review-outcomes migration ran on load. */
function migrated(seed: ReturnType<typeof workSeedWithSelfReview>): ReturnType<typeof workSeedWithSelfReview> {
  return { ...seed, phases: withReviewOutcomes(seed.phases) ?? seed.phases };
}

export const builtinBoardCatalog: BoardCatalogResponse = { boards: [workBoardInfo] };

function workingPhase(
  id: string,
  name: string,
  context: string,
  nextPhases: string[],
  extra: Partial<InstalledBoardInfo['phases'][number]> = {},
): InstalledBoardInfo['phases'][number] {
  return {
    id,
    name,
    title: name,
    kind: 'working',
    context,
    role: context,
    autoStart: false,
    nextPhases,
    transitions: [],
    ...extra,
  };
}

/** The built-in Work board as the catalog serves it today: one `work` context from Planning to PR review. */
export const workBoard: InstalledBoardInfo = {
  id: 'work',
  name: 'Work',
  title: 'Work',
  initialPhase: 'intake',
  phases: [
    {
      id: 'intake',
      name: 'Intake',
      title: 'Intake',
      kind: 'resting',
      nextPhases: ['triage', 'planning', 'pr-review', 'done', 'canceled'],
      transitions: [],
    },
    workingPhase('triage', 'Triage', 'triage', ['intake', 'planning', 'done', 'canceled']),
    workingPhase('planning', 'Planning', 'work', ['execute', 'triage', 'intake', 'done', 'canceled'], {
      exitTool: { id: 'submit_plan', autoApprove: false },
    }),
    workingPhase('execute', 'Building', 'work', ['review', 'planning', 'done', 'canceled']),
    workingPhase('review', 'Review', 'work', ['execute', 'intake', 'done', 'canceled']),
    workingPhase('pr-review', 'PR review', 'work', ['intake', 'done', 'canceled']),
    { id: 'done', name: 'Done', title: 'Done', kind: 'terminal', nextPhases: ['pr-review'], transitions: [] },
    {
      id: 'canceled',
      name: 'Canceled',
      title: 'Canceled',
      kind: 'terminal',
      nextPhases: ['intake', 'pr-review'],
      transitions: [],
    },
  ],
};

export const workBoardCatalog: BoardCatalogResponse = {
  boards: [workBoard],
};

/** The retired Review board, which the server still serves to a project with open cards on it. */
export const keptReviewBoard: InstalledBoardInfo = {
  id: 'review',
  title: 'Review',
  name: 'Review',
  initialPhase: 'intake',
  phases: [
    {
      id: 'intake',
      title: 'Intake',
      kind: 'resting',
      nextPhases: ['review', 'done', 'canceled'],
      transitions: [
        { outcome: null, to: 'review' },
        { outcome: null, to: 'done' },
        { outcome: null, to: 'canceled' },
      ],
    },
    {
      id: 'review',
      title: 'Reviewing',
      kind: 'working',
      context: 'review',
      role: 'review',
      nextPhases: ['intake', 'done', 'canceled'],
      // Both outcomes keep the card: that makes this phase the board's pull request review.
      outcomes: [
        { key: 'approve', label: 'Approve', to: 'review' },
        { key: 'request-changes', label: 'Request changes', to: 'review' },
      ],
      transitions: [
        { outcome: null, to: 'intake' },
        { outcome: null, to: 'done' },
        { outcome: null, to: 'canceled' },
      ],
    },
    { id: 'done', title: 'Done', kind: 'terminal', transitions: [{ outcome: null, to: 'review' }] },
    { id: 'canceled', title: 'Canceled', kind: 'terminal', transitions: [{ outcome: null, to: 'review' }] },
  ],
};
