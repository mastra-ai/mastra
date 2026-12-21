import { describe, expect, it } from 'vitest';
import { defaultBoard, orderedBoards } from './ordered-boards';

const bugs = { id: 'bugs' };
const work = { id: 'work' };
const ops = { id: 'ops' };

describe('orderedBoards', () => {
  it('puts the default board first and keeps the rest in catalog order', () => {
    expect(orderedBoards([bugs, work, ops])).toEqual([work, bugs, ops]);
  });
});

describe('defaultBoard', () => {
  it('is the Work board when the project has it', () => {
    expect(defaultBoard([bugs, work])).toBe(work);
  });

  it('is the first board in catalog order when the project has no Work board', () => {
    expect(defaultBoard([bugs, ops])).toBe(bugs);
  });

  it('is undefined for a project with no boards', () => {
    expect(defaultBoard([])).toBeUndefined();
  });
});
