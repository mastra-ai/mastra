import type { FactoryStageRuleContext, RuleGroup } from '@internal/factory-contract';

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createProviderWorkItemForTests } from '../storage/test-utils.js';
import { cardRuleFacts } from './card-facts.js';
import { BoardDefinitionError, defineBoard } from './define-board.js';
import { phaseRunDecision } from './phase-runner.js';
import { workBoard } from './work.js';

const LOW_EFFORT: RuleGroup = {
  operator: 'AND',
  conditions: [{ field: 'item.labels', operator: 'contains', value: 'effort:low' }],
};

function stageContext(stage: string): Readonly<FactoryStageRuleContext> {
  return {
    ingress: { type: 'human', id: 'ingress-1' },
    item: { id: 'item-1', title: 'Fix retries', url: 'https://github.test/acme/repo/issues/7', stages: [stage] },
    source: 'issue',
    stage,
    fromStage: 'backlog',
    toStage: stage,
  } as unknown as FactoryStageRuleContext;
}

const release = (phases: Record<string, unknown>) =>
  defineBoard({ id: 'release', name: 'Release', initialPhase: 'backlog', phases: phases as never });

describe('defineBoard phase fields', () => {
  it('migrates an old-style board to the same board as its new-style declaration', () => {
    const legacy = defineBoard({
      id: 'release',
      title: 'Release',
      initialPhase: 'backlog',
      phases: {
        backlog: { title: 'Backlog', kind: 'resting', next: 'build' },
        build: { title: 'Build', kind: 'working', role: 'review', next: 'done' },
        done: { title: 'Done', kind: 'terminal' },
      },
    });
    const current = defineBoard({
      id: 'release',
      name: 'Release',
      initialPhase: 'backlog',
      phases: {
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
        build: { name: 'Build', kind: 'working', runner: { context: 'review' }, nextPhases: ['done'] },
        done: { name: 'Done', kind: 'terminal' },
      },
    });

    for (const board of [legacy, current]) {
      expect(board.name).toBe('Release');
      // The old names stay readable, always equal to the new ones.
      expect(board.title).toBe('Release');
      expect(board.phases.build).toMatchObject({
        name: 'Build',
        title: 'Build',
        role: 'review',
        runner: { agentId: 'code-agent', context: 'review' },
        nextPhases: ['done'],
      });
      expect(board.allowsTransition('backlog', 'build')).toBe(true);
      expect(board.allowsTransition('backlog', 'done')).toBe(false);
      expect(board.roleForPhase('build')).toBe('review');
      expect(board.phaseForRole('review')).toBe('build');
    }
    expect(current.transitions).toEqual(legacy.transitions);
    expect(legacy.phases.backlog.next).toBe('build');
    expect(current.phases.backlog).not.toHaveProperty('next');
  });

  it('keeps the built-in Work board contexts as the old role names', () => {
    // Planning and Building share the `work` session, so the builder keeps the plan's context.
    expect(workBoard.phases.planning).toMatchObject({ name: 'Planning', runner: { context: 'work' } });
    expect(workBoard.phases.intake.nextPhases).toEqual(workBoard.transitions.intake.map(({ to }) => to));
  });

  it('accepts a defined board phase back as a declaration, as fixtures that extend a board do', () => {
    const copy = defineBoard({ id: 'copy', name: 'Copy', initialPhase: 'intake', phases: workBoard.phases });
    expect(copy.transitions).toEqual(workBoard.transitions);
    expect(copy.phases['pr-review']).toMatchObject({
      kind: 'working',
      runner: { context: 'review' },
      tools: ['factory_record_review_verdict', 'factory_review_source'],
    });
    expect(copy.phases['pr-review']).toMatchObject({ role: 'review' });
  });

  it('lists each next phase once when several outcomes lead to it', () => {
    const board = defineBoard({
      id: 'twice',
      name: 'Twice',
      initialPhase: 'backlog',
      phases: {
        backlog: { name: 'Backlog', kind: 'resting', outcomes: { ship: 'done', finish: 'done' } },
        done: { name: 'Done', kind: 'terminal' },
      },
    });
    expect(board.phases.backlog.nextPhases).toEqual(['done']);
  });

  it("keeps a working phase's outcomes, each going to one of its next phases, and rejects any that cannot", () => {
    const outcomes = [
      { key: 'ship', label: 'Ready to ship', to: 'done' },
      { key: 'back', label: 'Needs more work', to: 'backlog' },
    ];
    const board = release({
      backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
      build: { name: 'Build', kind: 'working', nextPhases: ['done', 'backlog'], outcomes },
      done: { name: 'Done', kind: 'terminal' },
    });
    expect(board.phases.build).toMatchObject({ outcomes, nextPhases: ['done', 'backlog'] });

    const build = (fields: Record<string, unknown>) =>
      release({
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
        build: { name: 'Build', kind: 'working', nextPhases: ['done'], ...fields },
        done: { name: 'Done', kind: 'terminal' },
      });
    expect(() => build({ outcomes: [{ key: 'back', label: 'Back', to: 'backlog' }] })).toThrow(
      new BoardDefinitionError(
        'Phase "build" outcome "back" goes to "backlog", which is not one of its nextPhases (done).',
      ),
    );
    expect(() =>
      build({
        outcomes: [
          { key: 'ship', label: 'Ship', to: 'done' },
          { key: 'ship', label: 'Ship again', to: 'done' },
        ],
      }),
    ).toThrow(new BoardDefinitionError('Phase "build" declares outcome "ship" more than once.'));
    expect(() => build({ outcomes: [{ key: 'ship', to: 'done' }] })).toThrow(
      new BoardDefinitionError('Phase "build" outcome "ship" needs a label.'),
    );
    expect(() => build({ outcomes: [{ key: 'ship', label: 'Ship', to: 'done', move: true }] })).toThrow(
      new BoardDefinitionError('Phase "build" outcomes may only set key, label and to.'),
    );
    expect(() => build({ outcomes: [] })).toThrow(
      new BoardDefinitionError('Phase "build" outcomes must list 1 to 20 outcomes.'),
    );
    expect(() =>
      release({
        backlog: {
          name: 'Backlog',
          kind: 'resting',
          nextPhases: ['done'],
          outcomes: [{ key: 'ship', label: 'Ship', to: 'done' }],
        },
        done: { name: 'Done', kind: 'terminal' },
      }),
    ).toThrow(new BoardDefinitionError('Phase "backlog" is resting; only a working phase lists outcomes.'));
  });

  it('runs a working phase in the work context unless it names one, and rejects conflicting names', () => {
    const board = release({
      backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
      build: { name: 'Build', kind: 'working' },
    });
    expect(board.roleForPhase('build')).toBe('work');
    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting' },
        build: { name: 'Build', kind: 'working', role: 'plan', runner: { context: 'build' } },
      }),
    ).toThrow(new BoardDefinitionError('Phase "build" sets both role and runner.context; drop the deprecated role.'));
    expect(() => release({ backlog: { name: 'Backlog', title: 'Waiting', kind: 'resting' } })).toThrow(
      new BoardDefinitionError('Phase "backlog" sets both name and title; drop the deprecated title.'),
    );
    expect(() => release({ backlog: { kind: 'resting' } })).toThrow(
      new BoardDefinitionError('Phase "backlog" must declare a name.'),
    );
    for (const agentId of ['not an id', '', 'x'.repeat(65), 7]) {
      expect(() =>
        release({
          backlog: { name: 'Backlog', kind: 'resting' },
          build: { name: 'Build', kind: 'working', runner: { agentId } },
        }),
      ).toThrow(new BoardDefinitionError('Phase "build" runner.agentId must be an agent id.'));
    }
    // In another case it would pass for a second agent beside Factory's own.
    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting' },
        build: { name: 'Build', kind: 'working', runner: { agentId: 'Code-Agent' } },
      }),
    ).toThrow(new BoardDefinitionError('Phase "build" runner.agentId must be "code-agent" in lower case.'));
  });

  it('lets a phase name an agent the host runs, by any valid id', () => {
    const board = release({
      backlog: { name: 'Backlog', kind: 'resting' },
      triage: { name: 'Triage', kind: 'working', runner: { agentId: 'support-agent' } },
      audit: { name: 'Audit', kind: 'working', runner: { agentId: '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f' } },
      build: { name: 'Build', kind: 'working', runner: { skill: 'ship' } },
    });

    expect(board.phases.triage.runner?.agentId).toBe('support-agent');
    expect(board.phases.audit.runner?.agentId).toBe('3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f');
    expect(board.phases.build.runner?.agentId).toBe('code-agent');
  });

  it('lets a phase name the pack or the model its runs route on, and keeps a phase without one unnamed', () => {
    const pack = { kind: 'pack', packId: '5b1f6f0e-6f0c-4f55-9d3b-0c8a5f1f2a11' } as const;
    const model = { kind: 'model', modelId: 'deepseek/deepseek-flash', thinkingLevel: 'high' } as const;
    const board = release({
      backlog: { name: 'Backlog', kind: 'resting' },
      triage: { name: 'Triage', kind: 'working', runner: { model: pack } },
      review: { name: 'Review', kind: 'working', runner: { model } },
      build: { name: 'Build', kind: 'working', runner: { skill: 'ship' } },
    });

    expect(board.phases.triage.runner?.model).toEqual(pack);
    expect(board.phases.review.runner?.model).toEqual(model);
    expect(board.phases.build.runner).not.toHaveProperty('model');
  });

  it('refuses a runner.model no session could run on', () => {
    for (const model of [
      { kind: 'pack', packId: 'two words' },
      { kind: 'pack', packId: 'x'.repeat(65) },
      { kind: 'model', modelId: 'flash', thinkingLevel: 'low' },
      { kind: 'model', modelId: 'deepseek/deepseek-flash' },
      { kind: 'model', modelId: 'deepseek/deepseek-flash', thinkingLevel: 'loud' },
      { kind: 'pack', packId: 'cheap', modelId: 'deepseek/deepseek-flash' },
      'cheap',
    ]) {
      expect(() =>
        release({
          backlog: { name: 'Backlog', kind: 'resting' },
          build: { name: 'Build', kind: 'working', runner: { model } as never },
        }),
      ).toThrow(
        new BoardDefinitionError(
          `Phase "build" runner.model must be { kind: 'pack', packId } or { kind: 'model', modelId: 'provider/model', thinkingLevel }.`,
        ),
      );
    }
  });

  it('keeps working-phase fields off resting and terminal phases', () => {
    for (const field of [
      { runner: { skill: 'ship' } },
      { autoStart: true },
      { autoStartWhen: LOW_EFFORT },
      { exitTool: 'ship_it' },
    ]) {
      expect(() => release({ backlog: { name: 'Backlog', kind: 'resting', ...field } })).toThrow(
        `Phase "backlog" is resting and cannot declare ${Object.keys(field)[0]}.`,
      );
    }
  });

  it('starts a phase on its own only when autoStart is set and its condition matches the card', () => {
    const board = release({
      backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['always', 'lowEffort', 'manual'] },
      always: { name: 'Always', kind: 'working', autoStart: true },
      lowEffort: { name: 'Low effort', kind: 'working', autoStart: true, autoStartWhen: LOW_EFFORT },
      manual: { name: 'Manual', kind: 'working' },
    });
    const facts = (label: string) =>
      cardRuleFacts({
        title: 'Fix',
        externalSource: null,
        metadata: { labels: [label] },
        stages: ['backlog'],
        workItem: createProviderWorkItemForTests({ id: 'item-1', title: 'Fix', source: null, metadata: null }),
      });
    const lowEffort = facts('effort:low');
    const highEffort = facts('effort:high');

    expect(board.startsAutomatically('always')).toBe(true);
    expect(board.startsAutomatically('lowEffort', lowEffort)).toBe(true);
    expect(board.startsAutomatically('lowEffort', highEffort)).toBe(false);
    expect(board.startsAutomatically('lowEffort')).toBe(false);
    expect(board.startsAutomatically('manual', lowEffort)).toBe(false);
    expect(board.startsAutomatically('backlog', lowEffort)).toBe(false);
    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting' },
        lowEffort: { name: 'Low effort', kind: 'working', autoStartWhen: LOW_EFFORT },
      }),
    ).toThrow('Phase "lowEffort" autoStartWhen needs autoStart.');
    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting' },
        lowEffort: {
          name: 'Low effort',
          kind: 'working',
          autoStart: true,
          autoStartWhen: { operator: 'AND', conditions: [{ field: 'item.body', operator: 'exists' }] },
        },
      }),
    ).toThrow(/autoStartWhen is not a valid condition/);
  });

  it('keeps the exit tool on the phase and adds no rule that moves the card', async () => {
    const board = release({
      backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['planning'] },
      planning: {
        name: 'Planning',
        kind: 'working',
        runner: { context: 'build' },
        exitTool: { id: 'submit_plan', autoApprove: true, autoApproveWhen: LOW_EFFORT },
        nextPhases: ['building', 'backlog'],
      },
      building: {
        name: 'Building',
        kind: 'working',
        runner: { context: 'build' },
        exitTool: 'ship_it',
        nextPhases: ['done'],
      },
      done: { name: 'Done', kind: 'terminal' },
    });
    expect(board.phases.planning.exitTool).toEqual({
      id: 'submit_plan',
      autoApprove: true,
      autoApproveWhen: LOW_EFFORT,
    });
    expect(board.phases.building.exitTool).toEqual({ id: 'ship_it', autoApprove: false });

    // The exit tool adds no rule that moves the card: its success is the phase's outcome, applied when the run ends.
    expect(board.tools).toEqual({});
    expect(board.phases.planning.nextPhases).toEqual(['building', 'backlog']);
  });

  it('lets a board that keeps the built-in Work tool rules end Planning with submit_plan', () => {
    const board = defineBoard({
      id: 'work-plus',
      name: 'Work plus',
      initialPhase: 'intake',
      tools: workBoard.tools,
      phases: {
        ...workBoard.phases,
        planning: {
          ...workBoard.phases.planning,
          exitTool: { id: 'submit_plan', autoApprove: true, autoApproveWhen: LOW_EFFORT },
        },
      },
    });
    expect(board.tools).toEqual(workBoard.tools);
    expect(board.phases.planning).toMatchObject({ exitTool: { id: 'submit_plan', autoApprove: true } });
  });

  it('rejects exit tools that cannot end a phase', () => {
    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting' },
        stuck: { name: 'Stuck', kind: 'working', exitTool: 'ship_it' },
      }),
    ).toThrow('Phase "stuck" exit tool needs a next phase to move the card to.');
    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['moving'] },
        moving: { name: 'Moving', kind: 'working', exitTool: 'factory_transition_work_item', nextPhases: ['backlog'] },
      }),
    ).toThrow('Phase "moving" cannot end with factory_transition_work_item: that tool already ends the phase.');
    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['one'] },
        one: {
          name: 'One',
          kind: 'working',
          exitTool: { id: 'ship_it', autoApproveWhen: LOW_EFFORT },
          nextPhases: ['backlog'],
        },
      }),
    ).toThrow('Phase "one" exitTool.autoApproveWhen needs autoApprove.');
  });

  it('refuses an exit tool that names a next phase: the agent or a tool moves the card', () => {
    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['planning'] },
        planning: {
          name: 'Planning',
          kind: 'working',
          exitTool: { id: 'submit_plan', next: 'building' },
          nextPhases: ['building', 'backlog'],
        },
        building: { name: 'Building', kind: 'working', nextPhases: ['backlog'] },
      }),
    ).toThrow('Phase "planning" exitTool must be a tool name or { id, autoApprove, autoApproveWhen }.');
  });

  it('lets a working phase grant Factory tools, and only Factory phase tools', () => {
    const board = release({
      backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['check'] },
      check: {
        name: 'Check',
        kind: 'working',
        runner: { context: 'review' },
        tools: ['factory_record_review_verdict', 'factory_record_review_verdict'],
        nextPhases: ['backlog'],
      },
    });
    expect(board.phases.check).toMatchObject({ tools: ['factory_record_review_verdict'] });

    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['check'] },
        check: { name: 'Check', kind: 'working', tools: ['shell' as never], nextPhases: ['backlog'] },
      }),
    ).toThrow('shell is not a Factory phase tool');
    expect(() =>
      release({
        backlog: {
          name: 'Backlog',
          kind: 'resting',
          tools: ['factory_review_source'] as never,
          nextPhases: ['check'],
        },
        check: { name: 'Check', kind: 'working', nextPhases: ['backlog'] },
      }),
    ).toThrow('cannot declare tools');
  });

  it('lets a runner pursue its work as a goal, carried on the run it starts', async () => {
    const board = release({
      backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
      build: {
        name: 'Build',
        kind: 'working',
        runner: { context: 'release', skill: 'release-notes', goal: { objective: 'Notes are published.', maxRuns: 5 } },
      },
    });
    expect(board.phases.build).toMatchObject({
      runner: { goal: { objective: 'Notes are published.', maxRuns: 5 } },
    });
    expect(phaseRunDecision(board, 'build', stageContext('build'))).toMatchObject({
      skillName: 'release-notes',
      goal: { objective: 'Notes are published.', maxRuns: 5 },
    });

    const withGoal = (goal: unknown) => () =>
      release({
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
        build: { name: 'Build', kind: 'working', runner: { skill: 'release-notes', goal: goal as never } },
      });
    expect(withGoal({})).toThrow('Phase "build" runner.goal must state an objective.');
    expect(withGoal({ objective: ' ' })).toThrow('runner.goal.objective must be non-empty text of at most 2000');
    expect(withGoal({ objective: 'x'.repeat(2001) })).toThrow('runner.goal.objective must be non-empty text');
    expect(withGoal({ objective: 'Ship.', maxRuns: 0 })).toThrow('must be a whole number from 1 to 50.');
    expect(withGoal({ objective: 'Ship.', maxRuns: 51 })).toThrow('must be a whole number from 1 to 50.');
    expect(withGoal({ objective: 'Ship.', maxRuns: 2.5 })).toThrow('must be a whole number from 1 to 50.');
    expect(withGoal({ objective: 'Ship.', judge: 'x' })).toThrow('runner.goal may only set objective and maxRuns.');
    // A goal is pursued by the skill's run: without a skill, nothing would start to pursue it.
    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
        build: { name: 'Build', kind: 'working', runner: { goal: { objective: 'Ship.' } } },
      }),
    ).toThrow('Phase "build" runner.goal needs runner.skill');
    // A host agent is prompted rather than started on a skill, so its prompt run pursues the goal.
    const hosted = release({
      backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
      build: { name: 'Build', kind: 'working', runner: { agentId: 'support-agent', goal: { objective: 'Ship.' } } },
    });
    expect(hosted.phases.build.runner?.goal).toEqual({ objective: 'Ship.' });
  });

  it('starts the runner skill with its instructions for every source, ignoring a declared onEnter', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const onEnter = vi.fn(() => ({
      type: 'invokeSkill',
      idempotencyKey: 'manual',
      role: 'release',
      prompt: 'Ship it.',
    }));
    const board = release({
      backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
      build: {
        name: 'Build',
        kind: 'working',
        runner: { context: 'release', skill: 'release-notes', instructions: 'Keep it short.' },
        onEnter: { manual: onEnter },
      },
    });

    const expected = {
      type: 'invokeSkill',
      idempotencyKey: 'ingress-1:build:release-notes',
      role: 'release',
      skillName: 'release-notes',
      arguments: 'Work item (https://github.test/acme/repo/issues/7)\n\nKeep it short.',
      // Entering from another phase, the skill starts even when that phase's agent made the move.
      startsAfterOwnMove: true,
    };
    expect(phaseRunDecision(board, 'build', stageContext('build'))).toEqual(expected);
    expect(phaseRunDecision(board, 'build', { ...stageContext('build'), source: 'manual' })).toEqual(expected);
    expect(onEnter).not.toHaveBeenCalled();

    // Declaring the defined phase again, as a board that extends this one does, starts the same run.
    const again = release({ backlog: board.phases.backlog, build: board.phases.build });
    expect(phaseRunDecision(again, 'build', stageContext('build'))).toEqual(expected);
    expect(() =>
      release({
        backlog: { name: 'Backlog', kind: 'resting' },
        build: { name: 'Build', kind: 'working', runner: { skill: 'Not A Skill' } },
      }),
    ).toThrow('Phase "build" runner.skill must be a skill name.');
  });

  it('warns once per board that still uses deprecated fields', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const legacy = {
      id: 'legacy-release',
      title: 'Release',
      initialPhase: 'backlog',
      phases: {
        backlog: { title: 'Backlog', kind: 'resting', next: 'build' },
        build: {
          title: 'Build',
          kind: 'working',
          role: 'publisher',
          outcomes: { done: 'done' },
          onEnter: { issue: () => undefined },
          onExit: { issue: () => undefined },
        },
        done: { title: 'Done', kind: 'terminal' },
      },
    } as const;

    const board = defineBoard(legacy);
    defineBoard(legacy);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toBe(
      '[Mastra Factory] Board "legacy-release" uses deprecated fields: title → name, phases.backlog.title → name, ' +
        'phases.backlog.next → nextPhases, phases.build.title → name, phases.build.role → runner.context, ' +
        'phases.build.outcomes map → nextPhases, or a list of outcomes, phases.done.title → name. They still work but will be removed in a ' +
        'future release. It also declares phases.build.onEnter, phases.build.onExit, which are ignored; use ' +
        "runner.skill to start a phase's run.",
    );
    // The outcome's target stays an allowed move; the handlers are not kept on the board.
    expect(board.phases.build.nextPhases).toEqual(['done']);
    expect(board.phases.build).not.toHaveProperty('onEnter');
    expect(board.phases.build).not.toHaveProperty('onExit');
  });

  it('warns once per board that a transition policy is deprecated, and still keeps the policy', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const transitionPolicy = () => undefined;
    const gated = {
      id: 'policy-release',
      name: 'Release',
      initialPhase: 'backlog',
      transitionPolicy,
      phases: {
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['done'] },
        done: { name: 'Done', kind: 'terminal' },
      },
    } as const;

    const board = defineBoard(gated);
    defineBoard(gated);
    defineBoard({ ...gated, id: 'policy-release-2' });

    expect(board.transitionPolicy).toBe(transitionPolicy);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      '[Mastra Factory] Board "policy-release" uses deprecated fields: transitionPolicy → phases.*.nextPhases and exitTool. ' +
        'They still work but will be removed in a future release.',
      '[Mastra Factory] Board "policy-release-2" uses deprecated fields: transitionPolicy → phases.*.nextPhases and exitTool. ' +
        'They still work but will be removed in a future release.',
    ]);
  });

  it('stays quiet for new fields, built-in boards and defined phases declared again', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    defineBoard({
      id: 'current-release',
      name: 'Release',
      initialPhase: 'backlog',
      phases: {
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['build'] },
        build: {
          name: 'Build',
          kind: 'working',
          runner: { context: 'publisher' },
          nextPhases: ['done'],
        },
        done: { name: 'Done', kind: 'terminal' },
      },
    });
    defineBoard({ id: 'work-again', name: 'Work', initialPhase: 'intake', phases: workBoard.phases });

    expect(warn).not.toHaveBeenCalled();
  });

  it('still reads title, role and next from a defined board, so code written for older versions keeps working', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());

    // How apps extended the Work board before `name` replaced `title`.
    const relaxed = defineBoard({
      id: workBoard.id,
      title: workBoard.title,
      initialPhase: workBoard.initialPhase,
      phases: workBoard.phases,
      tools: workBoard.tools,
    });

    expect(workBoard.title).toBe('Work');
    expect(relaxed).toMatchObject({ name: 'Work', title: 'Work' });
    expect(relaxed.phases.planning).toMatchObject({ name: 'Planning', title: 'Planning', role: 'work' });
    // Only the board's own `title:` is reported; the re-declared phases are not.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('Board "work" uses deprecated fields: title → name. ');

    const legacy = defineBoard({
      id: 'legacy-next',
      title: 'Release',
      initialPhase: 'backlog',
      phases: {
        backlog: { title: 'Backlog', kind: 'resting', next: 'build' },
        build: { title: 'Build', kind: 'working', role: 'publisher', next: 'done' },
        done: { title: 'Done', kind: 'terminal' },
      },
    });
    expect(legacy.phases.backlog).toMatchObject({ title: 'Backlog', next: 'build', nextPhases: ['build'] });
    expect(legacy.phases.build).toMatchObject({ role: 'publisher', runner: { context: 'publisher' } });
    // Resolved phases carry each old field next to its replacement, so declaring them again stays quiet.
    warn.mockClear();
    defineBoard({ id: 'legacy-next-again', name: 'Release', initialPhase: 'backlog', phases: legacy.phases });
    expect(warn).not.toHaveBeenCalled();
  });

  it('defines the built-in boards without deprecated fields', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    vi.resetModules();

    await import('./work.js');

    expect(warn).not.toHaveBeenCalled();
  });
});
