import { useMemo, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { UISpan } from '../types';
import { getAllSpanIds } from './get-all-span-ids';

/**
 * Expanded node ids for a span tree. Every span starts open, spans that arrive later included, and the
 * rows the user collapsed stay collapsed. Only the collapses are stored, so the default is derived from
 * the data rather than synced with an effect.
 */
export function useExpandedSpanIds(hierarchicalSpans: UISpan[]) {
  const spanIds = useMemo(() => getAllSpanIds(hierarchicalSpans), [hierarchicalSpans]);
  const [collapsedSpanIds, setCollapsedSpanIds] = useState<string[]>([]);
  const collapsed = new Set(collapsedSpanIds);
  const expandedSpanIds = spanIds.filter(id => !collapsed.has(id));

  const setExpandedSpanIds: Dispatch<SetStateAction<string[]>> = next =>
    setCollapsedSpanIds(previous => {
      const wasCollapsed = new Set(previous);
      const before = spanIds.filter(id => !wasCollapsed.has(id));
      const expanded = new Set(typeof next === 'function' ? next(before) : next);
      // Collapses of spans not in the tree right now (a filtered or shorter one) stay for when they come back.
      const listed = new Set(spanIds);
      const unlisted = previous.filter(id => !listed.has(id));
      return [...unlisted, ...spanIds.filter(id => !expanded.has(id))];
    });

  return { expandedSpanIds, setExpandedSpanIds };
}
