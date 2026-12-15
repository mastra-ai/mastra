import { useEffect, useRef, useState } from 'react';

type OpenSpan = { traceId: string; spanId: string };

export interface HeldSpanOptions {
  traceId: string;
  selectedSpanId: string | undefined;
  /** Whether the span column is collapsed, or collapsing: only then is the span that was open held. */
  collapsed: boolean;
}

/**
 * The span the span column shows. Once its span closes, the column collapses with the drawer: until it has,
 * it keeps showing the span that was open, so the details fade out with it instead of leaving at once. Call
 * `release` once the collapse ends. Another trace never shows the last one's span.
 */
export function useHeldSpan({ traceId, selectedSpanId, collapsed }: HeldSpanOptions) {
  // The span last committed open. Read during the render a span closes in, so the column still has the
  // span it showed: the host's slot draws the selected span, and there is none any more. React runs pending
  // effects before it renders an update, so it is current by then.
  const lastOpen = useRef<OpenSpan | undefined>(undefined);
  useEffect(() => {
    if (selectedSpanId) lastOpen.current = { traceId, spanId: selectedSpanId };
  }, [traceId, selectedSpanId]);
  const [released, setReleased] = useState<OpenSpan>();

  const last = lastOpen.current;
  const held = collapsed && last !== released && last?.traceId === traceId ? last : undefined;

  return {
    spanId: selectedSpanId ?? held?.spanId,
    release: () => setReleased(lastOpen.current),
  };
}
