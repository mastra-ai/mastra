/** Keys the grid handles itself. Base UI's toolbar moves Left/Right but not by row, and has no Home/End. */
export type GridKey = 'ArrowUp' | 'ArrowDown' | 'Home' | 'End';

export function isGridKey(key: string): key is GridKey {
  return key === 'ArrowUp' || key === 'ArrowDown' || key === 'Home' || key === 'End';
}

/**
 * The cell `key` moves to from `index` in a grid of `count` cells laid out `columns` wide. Up and Down
 * move a row; moving down into a shorter last row lands on its last cell. Home and End go to the first
 * and last cell. `undefined` at the top or bottom edge.
 */
export function cellForKey({
  index,
  key,
  count,
  columns,
}: {
  index: number;
  key: GridKey;
  count: number;
  columns: number;
}): number | undefined {
  const lastIndex = count - 1;
  if (key === 'Home') return 0;
  if (key === 'End') return lastIndex;
  if (key === 'ArrowUp') return index >= columns ? index - columns : undefined;
  const onLastRow = Math.floor(index / columns) === Math.floor(lastIndex / columns);
  return onLastRow ? undefined : Math.min(index + columns, lastIndex);
}
