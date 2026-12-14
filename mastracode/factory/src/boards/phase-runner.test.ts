import type { FactoryStageRuleContext } from '@internal/factory-contract';

import { describe, expect, it } from 'vitest';
import { defineBoard } from './define-board.js';
import { phaseRunDecision } from './phase-runner.js';

const board = defineBoard({
  id: 'release',
  name: 'Release',
  initialPhase: 'queued',
  phases: {
    queued: { name: 'Queued', kind: 'resting', nextPhases: ['draft', 'check'] },
    draft: {
      name: 'Draft',
      kind: 'working',
      runner: {
        context: 'writer',
        skill: 'release-notes',
        instructions: 'Group by package.',
        goal: { objective: 'Notes cover every merged change.', maxRuns: 5 },
      },
      nextPhases: ['check', 'queued'],
    },
    check: {
      name: 'Check',
      kind: 'working',
      runner: { context: 'checker', skill: 'release-notes' },
      nextPhases: ['done', 'draft'],
    },
    seat: { name: 'Seat', kind: 'working', runner: { context: 'writer' }, nextPhases: ['done'] },
    done: { name: 'Done', kind: 'terminal' },
  },
});

function entering(
  fromStage: string,
  item: Partial<FactoryStageRuleContext['item']> = {},
): Pick<FactoryStageRuleContext, 'ingress' | 'item' | 'fromStage'> {
  return {
    ingress: { type: 'human', id: 'move-1' },
    fromStage,
    item: {
      id: 'item-1',
      source: 'manual',
      sourceKey: null,
      parentWorkItemId: null,
      title: 'v2 notes',
      url: 'https://example.test/cards/1',
      stages: [fromStage],
      acceptedAt: null,
      metadata: {},
      ...item,
    } as FactoryStageRuleContext['item'],
  };
}

describe('phaseRunDecision', () => {
  it("starts the runner's skill in its context with its instructions and goal on entry from another phase", () => {
    expect(phaseRunDecision(board, 'draft', entering('queued'))).toStrictEqual({
      type: 'invokeSkill',
      idempotencyKey: 'move-1:draft:release-notes',
      role: 'writer',
      skillName: 'release-notes',
      arguments: 'Work item (https://example.test/cards/1)\n\nGroup by package.',
      startsAfterOwnMove: true,
      goal: { objective: 'Notes cover every merged change.', maxRuns: 5 },
    });
  });

  it('names the work item by title when it has no URL, and adds no instructions the runner lacks', () => {
    expect(phaseRunDecision(board, 'check', entering('draft', { url: null }))).toStrictEqual({
      type: 'invokeSkill',
      idempotencyKey: 'move-1:check:release-notes',
      role: 'checker',
      skillName: 'release-notes',
      arguments: 'v2 notes',
      startsAfterOwnMove: true,
    });
  });

  it('names no agent on a run for the code agent, whether its phase names it or not', () => {
    const named = defineBoard({
      id: 'named',
      name: 'Named',
      initialPhase: 'queued',
      phases: {
        queued: { name: 'Queued', kind: 'resting', nextPhases: ['draft'] },
        draft: {
          name: 'Draft',
          kind: 'working',
          runner: { context: 'writer', agentId: 'code-agent', skill: 'release-notes' },
          nextPhases: ['done'],
        },
        done: { name: 'Done', kind: 'terminal' },
      },
    });
    expect(phaseRunDecision(board, 'check', entering('queued'))).not.toHaveProperty('agentId');
    expect(phaseRunDecision(named, 'draft', entering('queued'))).not.toHaveProperty('agentId');
  });

  it('keys two phases running the same skill from one move apart', () => {
    const draft = phaseRunDecision(board, 'draft', entering('queued'));
    const check = phaseRunDecision(board, 'check', entering('queued'));
    expect(draft?.idempotencyKey).not.toBe(check?.idempotencyKey);
  });

  it('supersedes the run in flight and resumes the skill when a card re-enters its phase', () => {
    expect(phaseRunDecision(board, 'draft', entering('draft'), { reenter: true })).toMatchObject({
      idempotencyKey: 'move-1:draft:release-notes',
      cancelInFlight: true,
      resume: true,
    });
    expect(phaseRunDecision(board, 'draft', entering('draft'), { reenter: true })).not.toHaveProperty(
      'startsAfterOwnMove',
    );
  });

  it('starts the runner on initial entry, without superseding anything', () => {
    const decision = phaseRunDecision(board, 'draft', entering('draft'), { initialEntry: true });
    expect(decision).toMatchObject({ skillName: 'release-notes', role: 'writer' });
    expect(decision).not.toHaveProperty('cancelInFlight');
    expect(decision).not.toHaveProperty('startsAfterOwnMove');
  });

  it('starts nothing for a replayed same-phase move, a runner with no skill, or a phase that is not working', () => {
    expect(phaseRunDecision(board, 'draft', entering('draft'))).toBeUndefined();
    expect(phaseRunDecision(board, 'seat', entering('queued'))).toBeUndefined();
    expect(phaseRunDecision(board, 'queued', entering('draft'))).toBeUndefined();
    expect(phaseRunDecision(board, 'done', entering('check'))).toBeUndefined();
    expect(phaseRunDecision(board, 'missing', entering('queued'))).toBeUndefined();
  });
});

describe('a phase run by a host agent', () => {
  const AGENT = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f';
  const hosted = defineBoard({
    id: 'bugs',
    name: 'Bugs',
    initialPhase: 'backlog',
    phases: {
      backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['doing', 'verify'] },
      doing: {
        name: 'Doing',
        kind: 'working',
        runner: {
          context: 'work',
          agentId: AGENT,
          instructions: 'Fix it.',
          goal: { objective: 'The bug no longer reproduces.', maxRuns: 3 },
        },
        nextPhases: ['verify'],
      },
      verify: {
        name: 'Verify',
        kind: 'working',
        runner: { context: 'checker', agentId: AGENT, skill: 'release-notes' },
        nextPhases: ['done'],
      },
      done: { name: 'Done', kind: 'terminal' },
    },
  });

  it('queues a prompt run for that agent on arrival without a skill, carrying the phase goal', () => {
    expect(phaseRunDecision(hosted, 'doing', entering('backlog'))).toStrictEqual({
      type: 'invokeSkill',
      idempotencyKey: `move-1:doing:${AGENT}`,
      role: 'work',
      agentId: AGENT,
      prompt: 'Work item (https://example.test/cards/1)\n\nFix it.',
      startsAfterOwnMove: true,
      goal: { objective: 'The bug no longer reproduces.', maxRuns: 3 },
    });
  });

  it('runs again when the card is re-entered, replacing the run in flight', () => {
    expect(phaseRunDecision(hosted, 'doing', entering('doing'), { reenter: true })).toMatchObject({
      agentId: AGENT,
      cancelInFlight: true,
      goal: { objective: 'The bug no longer reproduces.', maxRuns: 3 },
    });
  });

  it("names the agent on the phase's skill run", () => {
    expect(phaseRunDecision(hosted, 'verify', entering('backlog'))).toStrictEqual({
      type: 'invokeSkill',
      idempotencyKey: 'move-1:verify:release-notes',
      role: 'checker',
      agentId: AGENT,
      skillName: 'release-notes',
      arguments: 'Work item (https://example.test/cards/1)',
      startsAfterOwnMove: true,
    });
  });

  it("leaves the phase's model off the run, whichever agent the phase names", () => {
    const packed = defineBoard({
      id: 'packed',
      name: 'Packed',
      initialPhase: 'backlog',
      phases: {
        backlog: { name: 'Backlog', kind: 'resting', nextPhases: ['triage', 'build'] },
        triage: {
          name: 'Triage',
          kind: 'working',
          runner: { context: 'triage', agentId: AGENT, model: { kind: 'pack', packId: 'strong' } },
          nextPhases: ['build'],
        },
        build: {
          name: 'Build',
          kind: 'working',
          runner: {
            skill: 'release-notes',
            model: { kind: 'model', modelId: 'deepseek/deepseek-flash', thinkingLevel: 'low' },
          },
          nextPhases: ['done'],
        },
        done: { name: 'Done', kind: 'terminal' },
      },
    });

    const triage = phaseRunDecision(packed, 'triage', entering('backlog'));
    expect(triage).toMatchObject({ agentId: AGENT });
    expect(triage).not.toHaveProperty('model');
    expect(phaseRunDecision(packed, 'build', entering('backlog'))).not.toHaveProperty('model');
  });

  it('leaves a code-agent phase without a skill queuing nothing', () => {
    expect(phaseRunDecision(board, 'seat', entering('queued'))).toBeUndefined();
  });
});
