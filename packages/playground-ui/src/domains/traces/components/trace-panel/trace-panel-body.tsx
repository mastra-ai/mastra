import { useLayoutEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { useTracePanel } from './trace-panel-context';
import { TracePanelSpanColumn } from './trace-panel-span-column';
import { useTextHighlight } from '@/hooks/use-text-highlight';

/** The body's rendered width, once measured: `undefined` before, and where nothing lays out (as in jsdom). */
function useElementWidth() {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState<number>();
  useLayoutEffect(() => {
    if (!element || !('ResizeObserver' in globalThis)) return;
    const measure = () => setWidth(element.clientWidth || undefined);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return { ref: setElement, width };
}

export interface TracePanelBodyProps {
  /** The column on the left, typically a `TracePanel.Main`; it takes the room the span column leaves. */
  main: ReactNode;
  /**
   * The resizable column on the right, open while a span is; typically a `TracePanel.SpanDetail`. With the
   * root's `keepSpan` it is also open with no span selected, but only while the body is wide enough for both
   * columns at their minimum widths; narrower, it stays closed so the main column keeps its room.
   */
  span?: ReactNode;
}

/**
 * Lays its slots out side by side: main, span. The span column opens and closes by growing from and shrinking
 * to nothing, in step with the drawer widening around it, so the main column keeps its width. It is resizable
 * (down to a minimum width), remembered per trace entity type; the main column takes the rest. Search matches
 * are highlighted across every column while a query is active, and the first match in the span column is
 * brought into view when it opens.
 */
export function TracePanelBody({ main, span }: TracePanelBodyProps) {
  const { query } = useTracePanel();
  // A single hook call on the common ancestor covers both the span tree and the span detail, so span
  // names and payload values highlight together.
  const { ref: highlightRef } = useTextHighlight<HTMLDivElement>(query);
  const { ref: measureRef, width } = useElementWidth();

  return (
    <div
      ref={element => {
        highlightRef(element);
        measureRef(element);
      }}
      data-trace-columns
      // A container, so the span column lays its content out against the body's width.
      className="@container flex min-h-0 flex-1 overflow-hidden has-data-[separator=active]:cursor-col-resize has-data-[separator=active]:select-none"
    >
      {/* `min-w-96`: the timeline grid's own minimum, so its end never clips. */}
      <div data-trace-column="main" className="flex min-h-0 min-w-96 flex-1 flex-col">
        {main}
      </div>
      {span && <TracePanelSpanColumn bodyWidth={width}>{span}</TracePanelSpanColumn>}
    </div>
  );
}
