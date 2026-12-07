import { describe, expect, it } from 'vitest';
import { resolveWorkItemHumanUserId } from './work-item-human.js';

const entry = (by: string) => ({ stage: 'building', enteredAt: '2026-12-07T00:00:00Z', by });

describe('resolveWorkItemHumanUserId', () => {
  it('returns the most recent human mover, skipping later agent and rule moves', () => {
    expect(
      resolveWorkItemHumanUserId({
        createdBy: 'github:intake',
        stageHistory: [
          entry('user-a'),
          entry('user-lennart'),
          entry('agent:binding-1'),
          entry('factory-tool-result-rule'),
        ],
      }),
    ).toBe('user-lennart');
  });

  it('falls back to a human creator when no person moved the card', () => {
    expect(
      resolveWorkItemHumanUserId({
        createdBy: 'user-creator',
        stageHistory: [entry('github:poller'), entry('agent:binding-1'), entry('factory-project:fp-1')],
      }),
    ).toBe('user-creator');
  });

  it('does not let intake placement or event-route moves after a person override them', () => {
    expect(
      resolveWorkItemHumanUserId({
        createdBy: 'factory-intake-route',
        stageHistory: [
          entry('user-lennart'),
          entry('intake-route:route-1'),
          entry('factory-intake-route-again'),
          entry('factory-external-orchestrator'),
          entry('gitlab:someone'),
        ],
      }),
    ).toBe('user-lennart');
  });

  it('credits nobody for an intake-routed card no person moved', () => {
    expect(
      resolveWorkItemHumanUserId({
        createdBy: 'factory-intake-route',
        stageHistory: [entry('factory-intake-route'), entry('intake-route:route-1'), entry('gitlab:someone')],
      }),
    ).toBeUndefined();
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
