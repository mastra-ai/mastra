import {
  FACTORY_ROLE_STAGES,
  FACTORY_RULE_STAGES,
  isTerminalFactoryRuleStage,
  isWorkingFactoryRuleStage,
  MAX_BOARD_IDENTIFIER_LENGTH,
} from '@internal/factory-contract';
import { describe, expect, it } from 'vitest';
import { BoardDefinitionError, compileBoardDefinition, defineBoard, isDefinedBoard } from './define-board.js';
import { triageWorkBoard } from './test-utils.js';
import { workBoard } from './work.js';

describe('defineBoard', () => {
  it.each([
    '',
    ' queued',
    'queued ',
    'queued\n',
    'bad phase',
    'bad/phase',
    '-phase',
    '_phase',
    'é',
    'x'.repeat(MAX_BOARD_IDENTIFIER_LENGTH + 1),
  ])('rejects malformed board and phase identifiers: %j', identifier => {
    expect(() =>
      defineBoard({
        id: identifier,
        title: 'Release',
        initialPhase: 'queued',
        phases: { queued: { title: 'Queued', kind: 'resting' } },
      }),
    ).toThrow(BoardDefinitionError);
    expect(() =>
      defineBoard({
        id: 'release',
        title: 'Release',
        initialPhase: identifier,
        phases: { [identifier]: { title: 'Queued', kind: 'resting' } },
      }),
    ).toThrow(BoardDefinitionError);
  });

  it.each(['Release_1-ready', 'x'.repeat(MAX_BOARD_IDENTIFIER_LENGTH)])(
    'preserves valid board and phase identifiers: %s',
    identifier => {
      const board = defineBoard({
        id: identifier,
        title: 'Release',
        initialPhase: identifier,
        phases: { [identifier]: { title: 'Queued', kind: 'resting' } },
      });
      expect(board.id).toBe(identifier);
      expect(board.initialPhase).toBe(identifier);
      expect(Object.keys(board.phases)).toEqual([identifier]);
    },
  );

  it('normalizes linear and outcome transitions into unnamed moves', () => {
    const board = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'prepare',
      phases: {
        prepare: { title: 'Prepare', kind: 'resting', next: 'verify' },
        verify: {
          title: 'Verify',
          kind: 'working',
          role: 'verifier',
          outcomes: { approved: 'done', rejected: 'prepare' },
        },
        done: { title: 'Done', kind: 'terminal' },
      },
    });

    expect(board.transitions.prepare).toEqual([{ outcome: null, to: 'verify' }]);
    // Outcome names are gone: only their targets survive, as allowed moves.
    expect(board.transitions.verify).toEqual([
      { outcome: null, to: 'done' },
      { outcome: null, to: 'prepare' },
    ]);
    expect(board).not.toHaveProperty('rules');
    expect(board.allowsTransition('prepare', 'verify')).toBe(true);
    expect(board.allowsTransition('prepare', 'done')).toBe(false);
    expect(board.allowsTransition('verify', 'verify')).toBe(true);

    expect(Object.isFrozen(board.transitions.prepare[0])).toBe(true);
    expect(Reflect.set(board.transitions.prepare[0]!, 'to', 'done')).toBe(false);
    expect(board.allowsTransition('prepare', 'verify')).toBe(true);
    expect(board.allowsTransition('prepare', 'done')).toBe(false);
  });

  it('clones and freezes the public phase graph, keeping no declared handlers', () => {
    const phases = {
      start: {
        title: 'Start',
        kind: 'resting',
        nextPhases: ['done'],
        onEnter: { manual: () => undefined },
      },
      done: { title: 'Done', kind: 'terminal' },
    } as const;
    const board = defineBoard({ id: 'immutable', title: 'Immutable', initialPhase: 'start', phases });

    expect(Object.isFrozen(board.phases.start)).toBe(true);
    expect(Object.isFrozen(board.phases.start.nextPhases)).toBe(true);
    expect(board.phases.start).not.toHaveProperty('onEnter');

    expect(Reflect.set(phases.start.nextPhases, 0, 'start')).toBe(true);
    expect(board.phases.start.nextPhases).toEqual(['done']);

    expect(Reflect.set(board.phases.start, 'title', 'Mutated')).toBe(false);
    expect(Reflect.set(board.phases.start, 'kind', 'working')).toBe(false);
    expect(Reflect.set(board.phases.start.nextPhases, 0, 'start')).toBe(false);
  });

  it('rejects definitions whose transitions target missing phases', () => {
    expect(() =>
      defineBoard({
        id: 'broken',
        title: 'Broken',
        initialPhase: 'start',
        phases: {
          start: { title: 'Start', kind: 'resting', next: 'missing' },
        } as Record<string, { title: string; kind: 'resting'; next: string }>,
      }),
    ).toThrow(new BoardDefinitionError('Phase "start" targets undefined phase "missing".'));
  });

  it('validates an empty string next target instead of dropping it', () => {
    expect(() =>
      defineBoard({
        id: 'broken',
        title: 'Broken',
        initialPhase: 'start',
        phases: {
          start: { title: 'Start', kind: 'resting', next: '' },
        } as Record<string, { title: string; kind: 'resting'; next: string }>,
      }),
    ).toThrow(new BoardDefinitionError('Phase "start" targets undefined phase "".'));
  });

  describe('phase semantics', () => {
    const base = { id: 'semantics', title: 'Semantics', initialPhase: 'queued' } as const;
    const looseBoard = (phases: Record<string, unknown>) =>
      defineBoard({ ...base, phases: phases as Record<string, { title: string; kind: 'resting' }> });

    it('exposes declared kinds, roles, and role lookup in declaration order', () => {
      const board = defineBoard({
        ...base,
        phases: {
          queued: { title: 'Queued', kind: 'resting', next: 'shipping' },
          shipping: { title: 'Shipping', kind: 'working', role: 'release', next: 'verifying' },
          verifying: { title: 'Verifying', kind: 'working', role: 'release', next: 'shipped' },
          shipped: { title: 'Shipped', kind: 'terminal' },
        },
      });

      expect(board.phaseKind('queued')).toBe('resting');
      expect(board.phaseKind('shipping')).toBe('working');
      expect(board.phaseKind('shipped')).toBe('terminal');
      expect(board.phaseKind('unknown')).toBeUndefined();
      expect(board.isWorking('shipping')).toBe(true);
      expect(board.isWorking('queued')).toBe(false);
      expect(board.isWorking('unknown')).toBe(false);
      expect(board.isTerminal('shipped')).toBe(true);
      expect(board.isTerminal('shipping')).toBe(false);
      expect(board.isTerminal('unknown')).toBe(false);
      expect(board.contextForPhase('shipping')).toBe('release');
      expect(board.contextForPhase('queued')).toBeUndefined();
      expect(board.contextForPhase('shipped')).toBeUndefined();
      expect(board.phaseForContext('release')).toBe('shipping');
      expect(board.phaseForContext('work')).toBeUndefined();
      expect(board.phases.shipping.kind === 'working' && board.phases.shipping.runner.context).toBe('release');
      expect('runner' in board.phases.queued).toBe(false);
    });

    it('ignores inherited property names', () => {
      const board = defineBoard({
        ...base,
        phases: { queued: { title: 'Queued', kind: 'resting' } },
      });
      expect(board.phaseKind('constructor')).toBeUndefined();
      expect(board.contextForPhase('toString')).toBeUndefined();
      expect(board.phaseForContext('hasOwnProperty')).toBeUndefined();
    });

    it('rejects phases without a kind', () => {
      expect(() => looseBoard({ queued: { title: 'Queued' } })).toThrow(
        new BoardDefinitionError(`Phase "queued" must declare kind 'resting', 'working', or 'terminal'.`),
      );
      expect(() => looseBoard({ queued: { title: 'Queued', kind: 'idle' } })).toThrow(BoardDefinitionError);
    });

    it('rejects working phases with an invalid role', () => {
      const cases: unknown[] = ['', 'has space', 'x'.repeat(33), 42];
      for (const role of cases) {
        expect(() =>
          looseBoard({
            queued: { title: 'Queued', kind: 'resting', next: 'shipping' },
            shipping: { title: 'Shipping', kind: 'working', role },
          }),
        ).toThrow(new BoardDefinitionError('Working phase "shipping" must declare a valid context.'));
      }
    });

    it('rejects roles on resting and terminal phases', () => {
      expect(() => looseBoard({ queued: { title: 'Queued', kind: 'resting', role: 'bot' } })).toThrow(
        new BoardDefinitionError('Phase "queued" is resting and cannot declare a role.'),
      );
      expect(() =>
        looseBoard({
          queued: { title: 'Queued', kind: 'resting', next: 'shipped' },
          shipped: { title: 'Shipped', kind: 'terminal', role: 'bot' },
        }),
      ).toThrow(new BoardDefinitionError('Phase "shipped" is terminal and cannot declare a role.'));
    });

    it('requires the initial phase to be resting', () => {
      expect(() => looseBoard({ queued: { title: 'Queued', kind: 'working', role: 'bot' } })).toThrow(
        new BoardDefinitionError('Initial phase "queued" must be a resting phase.'),
      );
      expect(() => looseBoard({ queued: { title: 'Queued', kind: 'terminal' } })).toThrow(
        new BoardDefinitionError('Initial phase "queued" must be a resting phase.'),
      );
    });
  });

  it('defines the built-in Work lifecycle and phase behavior', () => {
    expect(workBoard.initialPhase).toBe('intake');
    // New projects' Work has no Triage.
    const flow: Record<string, string[]> = {
      intake: ['planning', 'pr-review', 'done', 'canceled'],
      planning: ['execute', 'intake', 'done', 'canceled'],
      execute: ['pr-review', 'planning', 'done', 'canceled'],
      'pr-review': ['intake', 'planning', 'execute', 'done', 'canceled'],
      done: ['pr-review'],
      canceled: ['intake', 'pr-review'],
    };
    // Projects stored before keep Triage, and the moves into and out of it.
    const withTriage: Record<string, string[]> = {
      ...flow,
      intake: ['triage', ...flow.intake!],
      triage: ['intake', 'planning', 'done', 'canceled'],
      planning: ['execute', 'triage', 'intake', 'done', 'canceled'],
    };
    for (const [board, moves] of [
      [workBoard, flow],
      [triageWorkBoard, withTriage],
    ] as const) {
      expect(Object.keys(board.phases).sort()).toEqual(Object.keys(moves).sort());
      for (const from of Object.keys(moves)) {
        for (const to of Object.keys(moves)) {
          // Staying put is always allowed.
          expect(board.allowsTransition(from, to), `${board === workBoard ? 'new' : 'older'}: ${from} -> ${to}`).toBe(
            from === to || moves[from]!.includes(to),
          );
        }
      }
    }
    // Each working phase starts its stored runner's skill, for every source; Intake and Done run nothing.
    const skills = Object.fromEntries(
      Object.entries(workBoard.phases).map(([key, phase]) => [
        key,
        phase.kind === 'working' ? phase.runner.skill : null,
      ]),
    );
    expect(skills).toEqual({
      intake: null,
      planning: 'factory-plan',
      execute: 'factory-build',
      'pr-review': 'factory-review',
      done: null,
      canceled: null,
    });
    expect(workBoard.phaseKind('intake')).toBe('resting');
    expect(triageWorkBoard.phases.triage).toMatchObject({ runner: { skill: 'factory-triage', context: 'triage' } });
    expect(workBoard.contextForPhase('planning')).toBe('work');
    expect(workBoard.contextForPhase('execute')).toBe('work');
    // The independent reviewer works the card in Review.
    expect(workBoard.contextForPhase('pr-review')).toBe('review');
    // The first phase of the `work` context; a run started on a resting Work card uses its role's lane instead.
    expect(workBoard.phaseForContext('work')).toBe('planning');
    expect(workBoard.isTerminal('done')).toBe(true);
    expect(workBoard.isTerminal('canceled')).toBe(true);
  });

  it('declares a working lane for each Work role, and Planning in the work context', () => {
    expect(['planning', 'execute', 'pr-review'].map(stage => workBoard.contextForPhase(stage))).toEqual([
      'work',
      'work',
      'review',
    ]);
    // Only projects whose Work kept Triage have a triage lane.
    expect(workBoard.contextForPhase('triage')).toBeUndefined();
    expect(triageWorkBoard.contextForPhase('triage')).toBe('triage');
  });

  it('rejects inherited property names as phases', () => {
    expect(() => workBoard.allowsTransition('toString', 'done')).not.toThrow();
    expect(workBoard.allowsTransition('toString', 'done')).toBe(false);
    expect(workBoard.allowsTransition('intake', 'constructor')).toBe(false);
  });
});

describe('defineBoard tool-result rules', () => {
  const phases = {
    queued: { title: 'Queued', kind: 'resting', next: 'shipped' },
    shipped: { title: 'Shipped', kind: 'terminal' },
  } as const;

  it('freezes declared tool rules and defaults to none', () => {
    const onResult = () => undefined;
    const board = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases,
      tools: { ship_it: { onResult } },
    });
    expect(board.tools.ship_it?.onResult).toBe(onResult);
    expect(Object.isFrozen(board.tools)).toBe(true);
    expect(Object.isFrozen(board.tools.ship_it)).toBe(true);
    expect(defineBoard({ id: 'bare', title: 'Bare', initialPhase: 'queued', phases }).tools).toEqual({});
  });

  it('rejects malformed tool rules at definition time', () => {
    const define = (tools: unknown) =>
      defineBoard({ id: 'release', title: 'Release', initialPhase: 'queued', phases, tools: tools as never });
    expect(() => define(new Map())).toThrow(BoardDefinitionError);
    expect(() => define({ 'bad name!': { onResult: () => undefined } })).toThrow(/invalid tool name/);
    expect(() => define({ ['x'.repeat(200)]: { onResult: () => undefined } })).toThrow(/invalid tool name/);
    expect(() => define({ ship_it: { onResult: 'nope' } })).toThrow(/onResult function/);
    expect(() => define({ ship_it: { onResult: () => undefined, extra: true } })).toThrow(/only onResult/);
    expect(() => define({ ship_it: () => undefined })).toThrow(BoardDefinitionError);
  });

  it('declares no tool rules on Work: Planning holds the card until its exit tool approves the plan', () => {
    expect(workBoard.tools).toEqual({});
    expect(workBoard.phases.planning).toMatchObject({ exitTool: { id: 'submit_plan', autoApprove: false } });
  });
});

describe('defineBoard sourceClosed', () => {
  const phases = {
    queued: { title: 'Queued', kind: 'resting', outcomes: { ship: 'shipped', drop: 'dropped' } },
    building: { title: 'Building', kind: 'working', role: 'work', next: 'shipped' },
    shipped: { title: 'Shipped', kind: 'terminal' },
    dropped: { title: 'Dropped', kind: 'terminal' },
  } as const;
  const define = (sourceClosed: unknown) =>
    defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'queued',
      phases,
      sourceClosed: sourceClosed as never,
    });

  it('exposes a frozen terminal-phase mapping and omits it when undeclared', () => {
    const board = define({ completed: 'shipped', canceled: 'dropped' });
    expect(board.sourceClosed).toEqual({ completed: 'shipped', canceled: 'dropped' });
    expect(Object.isFrozen(board.sourceClosed)).toBe(true);
    expect(define(undefined).sourceClosed).toBeUndefined();
    expect('sourceClosed' in define(undefined)).toBe(false);
  });

  it('rejects mappings to undefined or non-terminal phases and malformed shapes', () => {
    expect(() => define({ completed: 'missing', canceled: 'dropped' })).toThrow(/sourceClosed.completed "missing"/);
    expect(() => define({ completed: 'shipped', canceled: 'building' })).toThrow(/sourceClosed.canceled "building"/);
    expect(() => define({ completed: 'shipped', canceled: 'toString' })).toThrow(BoardDefinitionError);
    expect(() => define({ completed: 'shipped' })).toThrow(/exactly completed and canceled/);
    expect(() => define({ completed: 'shipped', canceled: 'dropped', extra: 'x' })).toThrow(
      /exactly completed and canceled/,
    );
    expect(() => define('shipped')).toThrow(/plain object/);
  });

  it('maps Work closures to its Done and Canceled phases', () => {
    expect(workBoard.sourceClosed).toEqual({ completed: 'done', canceled: 'canceled' });
  });
});

describe('isDefinedBoard', () => {
  const config = {
    id: 'release',
    name: 'Release',
    initialPhase: 'queued',
    phases: {
      queued: { name: 'Queued', kind: 'resting', nextPhases: ['shipped'] },
      shipped: { name: 'Shipped', kind: 'terminal' },
    },
  } as const;

  it('recognises a board an app declared with defineBoard(), but not a copy of it or a built-in board', () => {
    const board = defineBoard(config);

    expect(isDefinedBoard(board)).toBe(true);
    expect(isDefinedBoard({ ...board })).toBe(false);
    expect(isDefinedBoard(compileBoardDefinition(config))).toBe(false);
    expect(isDefinedBoard(workBoard)).toBe(false);
  });
});
