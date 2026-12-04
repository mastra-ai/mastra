import { describe, expect, it } from 'vitest';
import { cellInNextRow, isRowKey } from './grid-navigation';

// A 10-cell grid, 4 wide:
//  0 1 2 3
//  4 5 6 7
//  8 9
const grid = { count: 10, columns: 4 };

describe('cellInNextRow', () => {
  it('moves down by a full row', () => {
    expect(cellInNextRow({ ...grid, index: 1, key: 'ArrowDown' })).toBe(5);
  });

  it('moves up by a full row', () => {
    expect(cellInNextRow({ ...grid, index: 9, key: 'ArrowUp' })).toBe(5);
  });

  it('lands on the last cell when the row below is shorter', () => {
    expect(cellInNextRow({ ...grid, index: 7, key: 'ArrowDown' })).toBe(9);
  });

  it('stays put on the first row going up', () => {
    expect(cellInNextRow({ ...grid, index: 3, key: 'ArrowUp' })).toBeUndefined();
  });

  it('stays put on the last row going down', () => {
    expect(cellInNextRow({ ...grid, index: 8, key: 'ArrowDown' })).toBeUndefined();
  });

  it('stays put in a single-row grid', () => {
    expect(cellInNextRow({ index: 1, key: 'ArrowDown', count: 3, columns: 4 })).toBeUndefined();
    expect(cellInNextRow({ index: 1, key: 'ArrowUp', count: 3, columns: 4 })).toBeUndefined();
  });
});

describe('isRowKey', () => {
  it('accepts only the vertical arrows', () => {
    expect(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'Enter'].filter(isRowKey)).toEqual(['ArrowUp', 'ArrowDown']);
  });
});
