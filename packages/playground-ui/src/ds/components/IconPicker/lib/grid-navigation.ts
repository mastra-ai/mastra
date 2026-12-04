export type RowKey = 'ArrowUp' | 'ArrowDown';

export function isRowKey(key: string): key is RowKey {
  return key === 'ArrowUp' || key === 'ArrowDown';
}

/**
 * The cell one row up or down from `index` in a grid of `count` cells laid out `columns` wide.
 * Moving down into a shorter last row lands on its last cell. `undefined` at the top or bottom edge.
 */
export function cellInNextRow({
  index,
  key,
  count,
  columns,
}: {
  index: number;
  key: RowKey;
  count: number;
  columns: number;
}): number | undefined {
  if (key === 'ArrowUp') return index >= columns ? index - columns : undefined;
  const lastIndex = count - 1;
  const onLastRow = Math.floor(index / columns) === Math.floor(lastIndex / columns);
  return onLastRow ? undefined : Math.min(index + columns, lastIndex);
}
