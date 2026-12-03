export const comparisonCell = 'min-w-0 px-4 py-3';

/**
 * Items column plus one column per experiment. N is dynamic, so it goes through a CSS variable.
 * The columns keep their width at every viewport size: the page scrolls sideways instead.
 */
export const comparisonGridRow =
  'grid grid-cols-[minmax(22rem,26rem)_repeat(var(--compare-cols),minmax(32rem,1fr))] divide-x divide-border border-border';
