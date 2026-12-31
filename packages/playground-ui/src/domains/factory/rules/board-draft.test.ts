import { describe, expect, it } from 'vitest';

import { draftBody, draftChanged, draftOf, withKind } from './board-draft';
import type { StoredPhaseInfo } from './board-draft';

const rocket = { name: 'rocket', hue: 356 };

const boardWith = (phases: StoredPhaseInfo[], icon?: null) => ({
  name: 'Bugs',
  description: null,
  phases,
  ...(icon === null && { icon }),
});

describe('a board draft', () => {
  it('reads an unset icon the same whether the server sends null or, from before icons, no key', () => {
    const current = boardWith([{ key: 'inbox', name: 'Inbox', kind: 'resting', icon: null }], null);
    const older = boardWith([{ key: 'inbox', name: 'Inbox', kind: 'resting' }]);

    expect(draftOf(older)).toEqual(draftOf(current));
    expect(draftChanged(draftOf(current), older)).toBe(false);
  });

  it('counts as unchanged once a picked phase icon is cleared again', () => {
    const inbox: StoredPhaseInfo = { key: 'inbox', name: 'Inbox', kind: 'resting' };
    const board = boardWith([inbox]);
    const draft = draftOf(board);

    expect(draftChanged({ ...draft, phases: [{ ...inbox, icon: rocket }] }, board)).toBe(true);
    expect(draftChanged({ ...draft, phases: [{ ...inbox, icon: null }] }, board)).toBe(false);
  });

  it('counts as unchanged once a phase without an icon goes to another kind and back', () => {
    const board = boardWith(
      [
        { key: 'inbox', name: 'Inbox', kind: 'resting', nextPhases: ['triage'], icon: null },
        { key: 'triage', name: 'Triage', kind: 'resting', nextPhases: ['inbox'], icon: null },
      ],
      null,
    );
    const draft = draftOf(board);
    const working = withKind(draft.phases[1], 'working', draft.phases);
    const resting = withKind(working, 'resting', draft.phases);

    expect(draftChanged({ ...draft, phases: [draft.phases[0], resting] }, board)).toBe(false);
  });

  it('saves set icons and leaves never-set ones out, on the board and on each phase', () => {
    const board = boardWith(
      [
        { key: 'inbox', name: 'Inbox', kind: 'resting', icon: rocket },
        { key: 'done', name: 'Done', kind: 'terminal', icon: null },
      ],
      null,
    );
    const draft = draftOf(board);

    const body = draftBody(draft, board);
    expect(body).not.toHaveProperty('icon');
    expect(body.phases[0]).toEqual({ key: 'inbox', name: 'Inbox', kind: 'resting', icon: rocket });
    expect(body.phases[1]).not.toHaveProperty('icon');
    expect(draftBody({ ...draft, icon: rocket }, board).icon).toEqual(rocket);
  });

  it('sends null for a stored icon the draft clears, since a replace keeps the icons it is not sent', () => {
    const board = { ...boardWith([{ key: 'inbox', name: 'Inbox', kind: 'resting', icon: rocket }]), icon: rocket };
    const draft = draftOf(board);

    const body = draftBody({ ...draft, icon: null, phases: [{ ...draft.phases[0], icon: null }] }, board);
    expect(body.icon).toBeNull();
    expect(body.phases[0].icon).toBeNull();
  });
});
