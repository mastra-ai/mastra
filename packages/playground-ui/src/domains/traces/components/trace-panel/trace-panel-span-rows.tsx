import type { ReactNode } from 'react';

import { useExpandedSpanIds } from '../../hooks/use-expanded-span-ids';
import type { UISpan } from '../../types';
import { TraceSpanTimeline } from '../trace-span-timeline';
import type { TraceStreamingTimings } from '../trace-span-timeline';
import { TraceSpanTree } from '../trace-span-tree';
import type { TraceSpanTreeProps } from '../trace-span-tree';
import { useTracePanel } from './trace-panel-context';

export interface TracePanelSpanRowsProps {
  /** The spans the search kept, as a tree. */
  hierarchicalSpans: UISpan[];
  featuredSpanIds?: string[];
  streamingTimings?: TraceStreamingTimings;
  leading?: ReactNode;
  renderRowTrailing?: TraceSpanTreeProps['renderTrailing'];
}

/**
 * The span rows in the panel's layout. Every row starts expanded and the reader's collapses last while the
 * spans refresh; `TracePanel.Spans` mounts a new one per search query, so a search shows every match.
 */
export function TracePanelSpanRows({
  hierarchicalSpans,
  featuredSpanIds,
  streamingTimings,
  leading,
  renderRowTrailing,
}: TracePanelSpanRowsProps) {
  const { selectedSpanId, selectSpan, spanView } = useTracePanel();
  const { expandedSpanIds, setExpandedSpanIds } = useExpandedSpanIds(hierarchicalSpans);

  const viewProps = {
    hierarchicalSpans,
    onSpanClick: (id: string) => selectSpan(selectedSpanId === id ? undefined : id),
    selectedSpanId,
    expandedSpanIds,
    setExpandedSpanIds,
    featuredSpanIds,
    revealSpanId: featuredSpanIds?.at(-1),
    leadingSlot: leading,
  };

  if (spanView === 'timeline')
    return <TraceSpanTimeline {...viewProps} streamingTimings={streamingTimings} renderTrailing={renderRowTrailing} />;
  return <TraceSpanTree {...viewProps} renderTrailing={renderRowTrailing} />;
}
