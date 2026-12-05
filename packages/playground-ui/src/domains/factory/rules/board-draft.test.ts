import { describe, expect, it } from 'vitest';

import { draftBody, draftChanged, draftOf } from './board-draft';
import type { StoredPhaseInfo } from './board-draft';

const rocket = { name: 'rocket', color: 'pink' };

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

  it('saves set icons and leaves unset ones out, on the board and on each phase', () => {
    const draft = draftOf(
      boardWith(
        [
          { key: 'inbox', name: 'Inbox', kind: 'resting', icon: rocket },
          { key: 'done', name: 'Done', kind: 'terminal', icon: null },
        ],
        null,
      ),
    );

    const body = draftBody(draft);
    expect(body).not.toHaveProperty('icon');
    expect(body.phases[0]).toEqual({ key: 'inbox', name: 'Inbox', kind: 'resting', icon: rocket });
    expect(body.phases[1]).not.toHaveProperty('icon');
    expect(draftBody({ ...draft, icon: rocket }).icon).toEqual(rocket);
  });
});
