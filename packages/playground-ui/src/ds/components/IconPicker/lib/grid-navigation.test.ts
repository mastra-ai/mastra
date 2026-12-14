import { describe, expect, it } from 'vitest';
import { cellForKey, diagonalFromTopLeft, isGridKey } from './grid-navigation';

// A 10-cell grid, 4 wide:
//  0 1 2 3
//  4 5 6 7
//  8 9
const grid = { count: 10, columns: 4 };

describe('cellForKey', () => {
  it('moves down by a full row', () => {
    expect(cellForKey({ ...grid, index: 1, key: 'ArrowDown' })).toBe(5);
  });

  it('moves up by a full row', () => {
    expect(cellForKey({ ...grid, index: 9, key: 'ArrowUp' })).toBe(5);
  });

  it('lands on the last cell when the row below is shorter', () => {
    expect(cellForKey({ ...grid, index: 7, key: 'ArrowDown' })).toBe(9);
  });

  it('stays put on the first row going up', () => {
    expect(cellForKey({ ...grid, index: 3, key: 'ArrowUp' })).toBeUndefined();
  });

  it('stays put on the last row going down', () => {
    expect(cellForKey({ ...grid, index: 8, key: 'ArrowDown' })).toBeUndefined();
  });

  it('stays put in a single-row grid', () => {
    expect(cellForKey({ index: 1, key: 'ArrowDown', count: 3, columns: 4 })).toBeUndefined();
    expect(cellForKey({ index: 1, key: 'ArrowUp', count: 3, columns: 4 })).toBeUndefined();
  });
});

describe('cellForKey with Home and End', () => {
  it('goes to the first cell', () => {
    expect(cellForKey({ ...grid, index: 6, key: 'Home' })).toBe(0);
  });

  it('goes to the last cell', () => {
    expect(cellForKey({ ...grid, index: 2, key: 'End' })).toBe(9);
  });
});

describe('isGridKey', () => {
  it('accepts the vertical arrows, Home and End, and leaves Left/Right to the toolbar', () => {
    expect(['ArrowUp', 'ArrowDown', 'Home', 'End', 'ArrowLeft', 'ArrowRight', 'Enter'].filter(isGridKey)).toEqual([
      'ArrowUp',
      'ArrowDown',
      'Home',
      'End',
    ]);
  });
});

describe('diagonalFromTopLeft', () => {
  it('starts at the top-left cell and grows one step right or down', () => {
    // 4 columns: rows [0 1 2 3] [4 5 6 7]
    expect([0, 1, 4, 5, 3, 7].map(index => diagonalFromTopLeft(index, 4))).toEqual([0, 1, 1, 2, 3, 4]);
  });
});
