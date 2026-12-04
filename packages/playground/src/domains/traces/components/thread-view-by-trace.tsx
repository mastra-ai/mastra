import { ThreadTraceSkeleton } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import type { ThreadTraceSelectedSpan } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useTraceQueryAvailable } from '@mastra/react/hooks/capabilities';
import type { ReactNode } from 'react';
import { ThreadTurnsByTrace } from './thread-turns-by-trace';

export interface ThreadViewByTraceProps {
  threadId: string;
  /** A turn's Feedback view, e.g. a `TraceFeedbackTab` for that trace; the turns offer no Feedback without it. */
  turnFeedback?: (traceId: string) => ReactNode;
  /** Fires when a span detail opens or closes (`null`). */
  onSelectedSpanChange?: (selected: ThreadTraceSelectedSpan | null) => void;
  /** Opens a score from a trace's Scores tab; the app owns routing. */
  onOpenScore: (traceId: string, scoreId: string) => void;
  /** Turns loaded per page: the latest ones on open, then older ones as the reader scrolls up. */
  pageSize?: number;
}

/**
 * Studio's thread view: a `ThreadTrace` composition fed through the Mastra client. Loads the thread's
 * traces page by page (latest first), each turn's spans, and the record of the span the reader opens;
 * a host with its own transport composes `ThreadTrace` the same way with its own data.
 */
export function ThreadViewByTrace(props: ThreadViewByTraceProps) {
  // The store's capabilities pick the endpoint: the trace query, or `listTracesLight` on older stores.
  const queryTrace = useTraceQueryAvailable();
  if (queryTrace.isLoading) return <ThreadTraceSkeleton withFeedback={!!props.turnFeedback} />;
  return <ThreadTurnsByTrace {...props} withQueryTrace={queryTrace.enabled} />;
}
