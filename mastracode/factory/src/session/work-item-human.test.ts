import { describe, expect, it } from 'vitest';
import { NEW_PROJECT_SEED_ACTOR } from '../boards/project-boards.js';
import { DEFAULT_INTAKE_ROUTE_ACTOR } from '../storage/domains/boards/base.js';
import { HELD_CARD_SWEEP_ACTOR } from '../storage/domains/work-items/base.js';
import { resolveWorkItemHumanUserId } from './work-item-human.js';

const entry = (by: string) => ({ stage: 'building', enteredAt: '2026-12-07T00:00:00Z', by });

describe('resolveWorkItemHumanUserId', () => {
  it('returns the most recent human mover, skipping later agent and rule moves', () => {
    expect(
      resolveWorkItemHumanUserId({
        createdBy: 'github:intake',
        stageHistory: [
          entry('user_01A'),
          entry('user_01LENNART'),
          entry('agent:binding-1'),
          entry('factory-tool-result-rule'),
        ],
      }),
    ).toBe('user_01LENNART');
  });

  it('falls back to a human creator when no person moved the card', () => {
    expect(
      resolveWorkItemHumanUserId({
        createdBy: 'user_01CREATOR',
        stageHistory: [entry('github:poller'), entry('agent:binding-1'), entry('factory-project:fp-1')],
      }),
    ).toBe('user_01CREATOR');
  });

  it('does not let intake placement or event-route moves after a person override them', () => {
    expect(
      resolveWorkItemHumanUserId({
        createdBy: 'factory-intake-route',
        stageHistory: [
          entry('user_01LENNART'),
          entry('intake-route:route-1'),
          entry('factory-intake-route-again'),
          entry('factory-external-orchestrator'),
          entry('gitlab:someone'),
        ],
      }),
    ).toBe('user_01LENNART');
  });

  it('credits nobody for an intake-routed card no person moved', () => {
    expect(
      resolveWorkItemHumanUserId({
        createdBy: 'factory-intake-route',
        stageHistory: [entry('factory-intake-route'), entry('intake-route:route-1'), entry('gitlab:someone')],
      }),
    ).toBeUndefined();
  });

  it('falls back past a held-card sweep to the person who moved or created the card', () => {
    expect(
      resolveWorkItemHumanUserId({
        createdBy: 'user_01CREATOR',
        stageHistory: [entry('user_01LENNART'), entry(HELD_CARD_SWEEP_ACTOR)],
      }),
    ).toBe('user_01LENNART');
    expect(
      resolveWorkItemHumanUserId({ createdBy: 'user_01CREATOR', stageHistory: [entry(HELD_CARD_SWEEP_ACTOR)] }),
    ).toBe('user_01CREATOR');
  });

  it.each(['kq3VbX9pLmN2', 'auth0|64f1c2', 'alice@example.com', 'user-1', '42'])(
    'credits a person id %s from any auth provider',
    person => {
      expect(
        resolveWorkItemHumanUserId({
          createdBy: 'github:intake',
          stageHistory: [entry(person), entry('agent:binding-1')],
        }),
      ).toBe(person);
      expect(resolveWorkItemHumanUserId({ createdBy: person, stageHistory: [entry('factory-intake-route')] })).toBe(
        person,
      );
    },
  );

  // Every actor id Factory's own writers stamp on a phase move or `createdBy`.
  it.each([
    HELD_CARD_SWEEP_ACTOR,
    DEFAULT_INTAKE_ROUTE_ACTOR,
    NEW_PROJECT_SEED_ACTOR,
    'factory',
    'system',
    'automation',
    'local',
    '__factory_poll__',
    'factory-rule-dispatcher',
    'factory-tool-result-rule',
    'factory-intake-route',
    'factory-intake-route-again',
    'factory-external-orchestrator',
    'factory-slack',
    'factory-pr-provenance',
    'linear-connect-events',
    'intake-route:route-1',
    'agent:binding-1',
    'agent:session:session-1',
    'github:poller',
    'gitlab:someone',
    'factory-project:fp-1',
  ])('never credits system actor %s', actor => {
    expect(resolveWorkItemHumanUserId({ createdBy: actor, stageHistory: [entry(actor)] })).toBeUndefined();
  });

  it('returns undefined when nothing human touched the card', () => {
    expect(
      resolveWorkItemHumanUserId({
        createdBy: 'factory-project:fp-1',
        stageHistory: [entry('github:poller'), entry('agent:binding-1')],
      }),
    ).toBeUndefined();
  });
});
