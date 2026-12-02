import { useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

/**
 * The timeline's expanded rows: every span starts open, spans that arrive later included, and the
 * rows the user collapsed stay collapsed. Only the collapses are stored, so no effect re-syncs it.
 */
export function useExpandedSpanIds(spanIds: string[]) {
  const [collapsedSpanIds, setCollapsedSpanIds] = useState<string[]>([]);
  const collapsed = new Set(collapsedSpanIds);
  const expandedSpanIds = spanIds.filter(id => !collapsed.has(id));
  const setExpandedSpanIds: Dispatch<SetStateAction<string[]>> = next =>
    setCollapsedSpanIds(previous => {
      const wasCollapsed = new Set(previous);
      const before = spanIds.filter(id => !wasCollapsed.has(id));
      const expanded = new Set(typeof next === 'function' ? next(before) : next);
      return spanIds.filter(id => !expanded.has(id));
    });
  return { expandedSpanIds, setExpandedSpanIds };
}
