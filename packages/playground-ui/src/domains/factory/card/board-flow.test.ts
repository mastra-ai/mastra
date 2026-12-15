import type { InstalledBoardInfo } from '@mastra/client-js';
import { describe, expect, it } from 'vitest';

import { boardParts } from './board-flow';

const phase = (id: string, kind: 'resting' | 'working' | 'terminal') => ({
  id,
  name: id,
  title: id,
  kind,
  nextPhases: [],
  transitions: [],
});

const board = (...phases: InstalledBoardInfo['phases']): InstalledBoardInfo => ({
  id: 'custom',
  name: 'Custom',
  title: 'Custom',
  initialPhase: 'todo',
  phases,
});

describe('boardParts closing phases', () => {
  it('completes into the first terminal phase and cancels into the next, in the order the board lists them', () => {
    const parts = boardParts(
      board(phase('todo', 'resting'), phase('dropped', 'terminal'), phase('shipped', 'terminal')),
    );
    expect(parts).toMatchObject({ completed: 'dropped', canceled: 'shipped' });
  });

  it('closes into the only terminal phase either way, as the server does', () => {
    const parts = boardParts(board(phase('todo', 'resting'), phase('done', 'terminal')));
    expect(parts).toMatchObject({ completed: 'done', canceled: 'done' });
  });

  it('has no closing phases on a board without a terminal phase', () => {
    const parts = boardParts(board(phase('todo', 'resting')));
    expect(parts.completed).toBeUndefined();
    expect(parts.canceled).toBeUndefined();
  });
});

describe('boardParts review loop', () => {
  type Phase = InstalledBoardInfo['phases'][number];
  const working = (id: string, context: string, extra: Partial<Phase> = {}): Phase => ({
    ...phase(id, 'working'),
    context,
    ...extra,
  });
  const moves = (...to: string[]) => ({
    nextPhases: to,
    transitions: to.map(target => ({ outcome: null, to: target })),
  });
  const stays = (id: string) => ({ outcomes: [{ key: 'approve', label: 'Approved', to: id }] });

  it('reads self-review from the grant, pull request review from the outcome that stays, build and triage from contexts', () => {
    const parts = boardParts(
      board(
        phase('todo', 'resting'),
        working('think', 'triage', moves('make')),
        working('make', 'work', moves('self')),
        working('self', 'review', {
          ...moves('make', 'pr'),
          tools: ['source_control_create_change_request'],
          ...stays('self'),
        }),
        working('pr', 'review', { ...moves('make', 'done'), ...stays('pr') }),
        phase('done', 'terminal'),
      ),
    );
    expect(parts).toMatchObject({ triage: 'think', build: 'make', selfReview: 'self', pullRequestReview: 'pr' });
  });

  it('keeps self-review on the phase ending with factory_self_review when an earlier review phase grants the tool too', () => {
    const parts = boardParts(
      board(
        phase('todo', 'resting'),
        working('make', 'work', moves('qa')),
        working('qa', 'review', { ...moves('self'), tools: ['source_control_create_change_request'] }),
        working('self', 'review', {
          ...moves('make', 'done'),
          tools: ['source_control_create_change_request'],
          exitTool: { id: 'factory_self_review', autoApprove: true },
        }),
        phase('done', 'terminal'),
      ),
    );
    expect(parts.selfReview).toBe('self');
  });

  it('keeps self-review on the phase ending by opening the change request when an earlier review phase grants it too', () => {
    const parts = boardParts(
      board(
        phase('todo', 'resting'),
        working('make', 'work', moves('qa')),
        working('qa', 'review', { ...moves('self'), tools: ['source_control_create_change_request'] }),
        working('self', 'review', {
          ...moves('make', 'done'),
          tools: ['source_control_create_change_request'],
          exitTool: { id: 'source_control_create_change_request', autoApprove: true },
        }),
        phase('done', 'terminal'),
      ),
    );
    expect(parts.selfReview).toBe('self');
  });

  it('never takes a review step without an outcome that stays for the pull request review', () => {
    const parts = boardParts(
      board(
        phase('todo', 'resting'),
        working('make', 'work', moves('qa')),
        working('qa', 'review', moves('make', 'pr')),
        working('pr', 'review', { ...moves('make', 'done'), ...stays('pr') }),
        phase('done', 'terminal'),
      ),
    );
    expect(parts.pullRequestReview).toBe('pr');
    expect(parts.selfReview).toBeUndefined();
    expect(parts.triage).toBeUndefined();
  });
});
