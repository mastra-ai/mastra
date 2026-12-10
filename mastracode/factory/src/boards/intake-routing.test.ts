import type { RuleGroup } from '@internal/factory-contract';

import { describe, expect, it } from 'vitest';
import { cardRuleFacts } from './card-facts.js';
import { defineBoard } from './define-board.js';
import { intakeTargetProblem, planEventMove, resolveIntake } from './intake-routing.js';
import type { IntakeQuery } from './intake-routing.js';
import type { BoardRegistry } from './registry.js';
import { boardRegistryOf, createBoardRegistry } from './registry.js';
import { createTestBoard, createTriageWorkRegistry } from './test-utils.js';

type IntakeRoute = IntakeQuery['routes'][number];

// Work with Triage, as projects stored before new projects' Work dropped it: routes here target Triage.
const registry = createTriageWorkRegistry(createTestBoard());

const DOCS: RuleGroup = {
  operator: 'AND',
  conditions: [{ field: 'item.labels', operator: 'contains', value: 'docs' }],
};

function route(overrides: Partial<IntakeRoute> = {}) {
  return {
    id: 'route',
    enabled: true,
    when: null,
    target: { boardKey: 'work', phaseKey: 'triage' },
    // Files issues and pull requests alike, as stored routes always have.
    on: ['work_item.created'],
    ...overrides,
  } as IntakeRoute;
}

const placing = (target: { boardKey: string; phaseKey: string }) => ({ target, on: ['work_item.opened'] });

const issue = (labels: string[] = []) =>
  cardRuleFacts({
    title: 'Card',
    metadata: { labels },
    externalSource: { integrationId: 'github', type: 'issue', externalId: '1' },
  });

const pullRequest = cardRuleFacts({
  title: 'Patch',
  metadata: {},
  externalSource: { integrationId: 'github', type: 'pull-request', externalId: '2' },
});

/** A board whose first phase can't reach `fixing` directly: cards go through `triaged`. */
const stepwise = boardRegistryOf([
  defineBoard({
    id: 'stepwise',
    name: 'Stepwise',
    initialPhase: 'reported',
    phases: {
      reported: { name: 'Reported', kind: 'resting', nextPhases: ['triaged'] },
      triaged: { name: 'Triaged', kind: 'resting', nextPhases: ['fixing'] },
      fixing: { name: 'Fixing', kind: 'working', nextPhases: ['fixed'] },
      fixed: { name: 'Fixed', kind: 'terminal' },
    },
  }),
]);

const simpleBoard = (id: string, name = id.toUpperCase()) =>
  defineBoard({
    id,
    name,
    initialPhase: 'inbox',
    phases: {
      inbox: { name: 'Inbox', kind: 'resting' },
      done: { name: 'Done', kind: 'terminal' },
    },
  });

describe('resolveIntake', () => {
  const twoBoards = boardRegistryOf([simpleBoard('work'), simpleBoard('ship')]);
  const labelled = (id: string, boardKey: string, label: string) =>
    route({
      id,
      target: { boardKey, phaseKey: null },
      when: { operator: 'AND', conditions: [{ field: 'item.labels', operator: 'contains', value: label }] },
    });
  const everything = (id: string, boardKey: string) => route({ id, target: { boardKey, phaseKey: null } });

  it('names no fallback board: without a `work` board, nothing matching is still Not routed', () => {
    const renamed = boardRegistryOf([simpleBoard('platform', 'Work'), simpleBoard('ship')]);
    const resolution = resolveIntake({
      routes: [labelled('ship', 'ship', 'ship')],
      order: ['platform', 'ship'],
      facts: issue(['docs']),
      registry: renamed,
    });
    expect(resolution).toMatchObject({ outcome: 'not_routed' });
  });

  it('places only with a board’s own rules, skips disabled rules and boards not installed', () => {
    const routes = [
      { ...everything('off', 'ship'), enabled: false },
      everything('gone', 'docs'),
      everything('all', 'work'),
    ];
    const resolution = resolveIntake({
      routes,
      order: ['docs', 'ship', 'work'],
      facts: pullRequest,
      registry: twoBoards,
    });
    expect(resolution).toMatchObject({ outcome: 'placed', board: 'work', routeId: 'all' });
  });
});

/** Where intake files a new item with the board order derived from the rules, or undefined when it is Not routed. */
function resolveIntakePlacement(routes: IntakeRoute[], facts: ReturnType<typeof issue>, boards: BoardRegistry) {
  const resolution = resolveIntake({ routes, order: [], facts, registry: boards });
  return resolution.outcome === 'placed'
    ? { board: resolution.board, phase: resolution.phase, routeId: resolution.routeId }
    : undefined;
}

describe('resolveIntake with a derived order', () => {
  it("lands a card in the route's phase even when the first phase can't move to it", () => {
    const target = (phaseKey: string) => [route({ target: { boardKey: 'stepwise', phaseKey } })];
    expect(resolveIntakePlacement(target('triaged'), issue(), stepwise)).toEqual({
      board: 'stepwise',
      phase: 'triaged',
      routeId: 'route',
    });
    expect(resolveIntakePlacement(target('fixing'), issue(), stepwise)).toEqual({
      board: 'stepwise',
      phase: 'fixing',
      routeId: 'route',
    });
    expect(intakeTargetProblem(stepwise, placing({ boardKey: 'stepwise', phaseKey: 'fixing' }))).toBeUndefined();
    expect(intakeTargetProblem(stepwise, placing({ boardKey: 'stepwise', phaseKey: 'triaged' }))).toBeUndefined();
    // A phase gone since the rule was saved still falls back to the first phase.
    expect(resolveIntakePlacement(target('gone'), issue(), stepwise)).toEqual({
      board: 'stepwise',
      phase: 'reported',
      routeId: 'route',
    });
  });

  it('places nothing without routes', () => {
    expect(resolveIntakePlacement([], issue(), registry)).toBeUndefined();
  });

  it('asks boards in the order their first rules come, each with its own rules, skipping disabled ones and boards not installed', () => {
    const routes = [
      route({ id: 'disabled', enabled: false, target: { boardKey: 'release', phaseKey: 'shipping' } }),
      route({ id: 'docs', when: DOCS, target: { boardKey: 'work', phaseKey: 'planning' } }),
      route({ id: 'gone', target: { boardKey: 'gone', phaseKey: null } }),
      route({ id: 'release', target: { boardKey: 'release', phaseKey: null } }),
      route({ id: 'last' }),
    ];
    expect(resolveIntakePlacement(routes, issue(['docs']), registry)).toEqual({
      board: 'work',
      phase: 'planning',
      routeId: 'docs',
    });
    // Work's rules come first, so Work is asked first, and its catch-all takes what Docs doesn't.
    expect(resolveIntakePlacement(routes, issue(), registry)).toEqual({
      board: 'work',
      phase: 'triage',
      routeId: 'last',
    });
    expect(resolveIntakePlacement(routes.slice(2), issue(), registry)).toEqual({
      board: 'release',
      phase: 'queued',
      routeId: 'release',
    });
  });

  it('skips a board that is not installed and lands a missing or terminal phase in the initial phase', () => {
    expect(
      resolveIntakePlacement([route({ target: { boardKey: 'gone', phaseKey: null } }), route()], issue(), registry),
    ).toEqual({ board: 'work', phase: 'triage', routeId: 'route' });
    expect(
      resolveIntakePlacement([route({ target: { boardKey: 'work', phaseKey: 'gone' } })], issue(), registry),
    ).toEqual({ board: 'work', phase: 'intake', routeId: 'route' });
    expect(
      resolveIntakePlacement([route({ target: { boardKey: 'work', phaseKey: 'done' } })], issue(), registry),
    ).toEqual({ board: 'work', phase: 'intake', routeId: 'route' });
  });

  it('lands pull requests on Work only in Intake or PR review, keeps everything else out of PR review, and never on the retired Review board', () => {
    const to = (boardKey: string, phaseKey: string) => [route({ target: { boardKey, phaseKey } })];
    expect(resolveIntakePlacement(to('work', 'pr-review'), pullRequest, registry)).toEqual({
      board: 'work',
      phase: 'pr-review',
      routeId: 'route',
    });
    expect(resolveIntakePlacement(to('work', 'intake'), pullRequest, registry)).toEqual({
      board: 'work',
      phase: 'intake',
      routeId: 'route',
    });
    // A pull request card never enters the builder's lanes, so the next route places it.
    expect(
      resolveIntakePlacement(
        [route({ id: 'triage' }), route({ id: 'next', target: { boardKey: 'work', phaseKey: 'pr-review' } })],
        pullRequest,
        registry,
      ),
    ).toEqual({ board: 'work', phase: 'pr-review', routeId: 'next' });
    expect(resolveIntakePlacement(to('work', 'pr-review'), issue(), registry)).toBeUndefined();
    // A route a user pointed at the retired Review board no longer matches anything.
    expect(resolveIntakePlacement(to('review', 'review'), issue(), registry)).toBeUndefined();
    expect(resolveIntakePlacement(to('review', 'review'), pullRequest, registry)).toBeUndefined();
  });

  it("keeps a custom board's pull request review to pull requests, read from its outcomes, and a board that only reviews to them", () => {
    const review = (key: string) => ({
      name: 'QA',
      kind: 'working' as const,
      runner: { context: 'review' },
      outcomes: [{ key: 'ok', label: 'Looks good', to: key }],
      nextPhases: ['shipped'],
    });
    const boards = boardRegistryOf([
      defineBoard({
        id: 'delivery',
        name: 'Delivery',
        initialPhase: 'todo',
        phases: {
          todo: { name: 'To do', kind: 'resting', nextPhases: ['make', 'qa'] },
          make: { name: 'Make', kind: 'working', runner: { context: 'dev' }, nextPhases: ['qa'] },
          qa: review('qa'),
          shipped: { name: 'Shipped', kind: 'terminal' },
        },
      }),
      defineBoard({
        id: 'audit',
        name: 'Audit',
        initialPhase: 'inbox',
        phases: {
          inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['check'] },
          check: review('check'),
          shipped: { name: 'Shipped', kind: 'terminal' },
        },
      }),
    ]);
    const to = (boardKey: string, phaseKey: string) => [route({ target: { boardKey, phaseKey } })];
    expect(resolveIntakePlacement(to('delivery', 'qa'), pullRequest, boards)).toMatchObject({ phase: 'qa' });
    expect(resolveIntakePlacement(to('delivery', 'make'), pullRequest, boards)).toBeUndefined();
    expect(resolveIntakePlacement(to('delivery', 'make'), issue(), boards)).toMatchObject({ phase: 'make' });
    expect(resolveIntakePlacement(to('delivery', 'qa'), issue(), boards)).toBeUndefined();
    expect(resolveIntakePlacement(to('audit', 'inbox'), issue(), boards)).toBeUndefined();
    expect(resolveIntakePlacement(to('audit', 'check'), pullRequest, boards)).toMatchObject({ phase: 'check' });
  });

  it('places new cards only by routes that handle an arrival event', () => {
    const reopened = route({
      id: 'reopened',
      on: ['work_item.reopened'],
      target: { boardKey: 'work', phaseKey: 'intake' },
    });
    const both = route({ id: 'both', on: ['work_item.reopened', 'work_item.opened'] });
    expect(resolveIntakePlacement([reopened], issue(), registry)).toBeUndefined();
    expect(resolveIntakePlacement([reopened, both], issue(), registry)).toEqual({
      board: 'work',
      phase: 'triage',
      routeId: 'both',
    });
  });
});

describe('intakeTargetProblem', () => {
  it('lets a route that only moves existing cards name a terminal phase too', () => {
    const closes = (boardKey: string, phaseKey: string) => ({
      target: { boardKey, phaseKey },
      on: ['work_item.closed'],
    });
    expect(intakeTargetProblem(registry, closes('work', 'done'))).toBeUndefined();
    expect(intakeTargetProblem(stepwise, closes('stepwise', 'fixing'))).toBeUndefined();
    expect(intakeTargetProblem(registry, placing({ boardKey: 'work', phaseKey: 'done' }))).toMatchObject({
      code: 'terminal_phase',
    });
    // The board and phase must still exist.
    expect(intakeTargetProblem(registry, closes('work', 'gone'))).toMatchObject({ code: 'unknown_phase' });
    expect(intakeTargetProblem(registry, closes('gone', 'done'))).toMatchObject({ code: 'unknown_board' });
  });
});

describe('card-move traces', () => {
  const twoBoards = boardRegistryOf([simpleBoard('work', 'Work'), simpleBoard('ship', 'Ship')]);
  const toShip = route({
    id: 'to-ship',
    on: ['work_item.updated'],
    target: { boardKey: 'work', phaseKey: null, moveToBoardKey: 'ship' },
  });
  const gone = route({
    id: 'gone',
    on: ['work_item.updated'],
    target: { boardKey: 'work', phaseKey: null, moveToBoardKey: 'platform' },
  });
  const card = {
    id: 'card-1',
    board: 'work',
    stages: ['inbox'],
    title: 'Card',
    metadata: {},
    externalSource: { integrationId: 'github', type: 'issue', externalId: '1' },
  } as unknown as Card;

  // Filing logs a skip only on its way to the winner; the trace names every skip, never as beaten.
  it.each([
    { routes: [gone, toShip], logged: ['gone'] },
    { routes: [toShip, gone], logged: [] },
  ])('shows a match whose target is gone as skipped, wherever it sits', ({ routes, logged }) => {
    const seen: string[] = [];
    const plan = planEventMove(
      {
        routes,
        event: { type: 'work_item.updated', labels: { added: ['x'], removed: [] } },
        item: card,
        registry: twoBoards,
        onSkip: skipped => seen.push(skipped.routeId),
      },
      { full: true },
    );
    expect(plan.move).toEqual({ board: 'ship', phase: 'inbox', routeId: 'to-ship' });
    expect(plan.rules.find(rule => rule.routeId === 'gone')).toEqual({
      routeId: 'gone',
      name: null,
      outcome: 'skipped',
      reason: 'board "platform" is not installed',
    });
    expect(seen).toEqual(logged);
  });

  // The tester answers what the dispatcher does: with no route and no queued move of the
  // integration's own, nothing moves the card.
  it.each([
    { fallback: undefined, plan: { outcome: 'stays' } },
    { fallback: { stage: 'done' }, plan: { outcome: 'rule_default', phase: 'done' } },
  ])('leaves a closed card put when no route takes the close: queued move $fallback', ({ fallback, plan }) => {
    expect(
      planEventMove({
        routes: [toShip],
        event: { type: 'work_item.closed', reason: 'completed' },
        item: card,
        registry: twoBoards,
        ...(fallback && { fallback }),
      }),
    ).toEqual({ ...plan, rules: [] });
  });
});
