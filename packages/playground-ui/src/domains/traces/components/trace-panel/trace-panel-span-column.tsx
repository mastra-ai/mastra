import { useId } from 'react';
import type { CSSProperties, ReactNode, TransitionEvent } from 'react';

import { TracePanelContext, useTracePanel } from './trace-panel-context';
import { useSpanColumnWidth } from './use-span-column-width';
import { useScrollToFirstHighlight } from '@/hooks/use-scroll-to-first-highlight';
import { PixelSeparator } from '@/lib/resize/pixel-separator';
import { cn } from '@/lib/utils';

// The main column's minimum width (its `min-w-96`): the timeline grid's own, two 12rem columns.
const MAIN_MIN = 384;
const SPAN_MIN = 384;

type SpanColumnStyle = CSSProperties & { '--trace-span-width': string };

export interface TracePanelSpanColumnProps {
  children: ReactNode;
}

/**
 * `TracePanel.Body`'s span column. It is always there: it grows from nothing while a span opens and shrinks
 * back to nothing once it closes, with the same timing as the drawer widening and narrowing around it, so
 * the main column keeps its width. Its content keeps its width meanwhile and fades in and out. A kept
 * column (`keepSpan`) with no span open stays closed in a body too narrow for it beside the main column.
 */
export function TracePanelSpanColumn({ children }: TracePanelSpanColumnProps) {
  const panel = useTracePanel();
  const { selectedSpanId, closedSpanId, clearClosedSpan, keepSpan, layoutKey, query } = panel;
  const open = !!selectedSpanId || keepSpan;
  const kept = !selectedSpanId && keepSpan;
  const { width, resize, commit } = useSpanColumnWidth(layoutKey);
  // A match deep in a large payload sits below the fold; the span tree must never be scrolled by this.
  const { ref: scrollToMatchRef } = useScrollToFirstHighlight<HTMLDivElement>(query, selectedSpanId);
  const id = useId();
  const style: SpanColumnStyle = { '--trace-span-width': `${width}px` };
  // While the column collapses, its content still draws the span the reader closed, so it fades out with it.
  const shownPanel = open || !closedSpanId ? panel : { ...panel, selectedSpanId: closedSpanId };
  // React wraps `transitioncancel` in a plain synthetic event, without `propertyName`: read it from the native event.
  const releaseClosedSpan = (event: TransitionEvent<HTMLDivElement>) => {
    if (!open && event.target === event.currentTarget && event.nativeEvent.propertyName === 'width') clearClosedSpan();
  };

  return (
    <>
      {open && (
        <PixelSeparator
          variant="pill"
          controls={id}
          label="Resize span details"
          width={width}
          min={SPAN_MIN}
          // The column never takes the room the main column needs.
          reserve={MAIN_MIN}
          onResize={resize}
          onResizeEnd={commit}
          // 768px: the main and span columns at their minimum widths.
          className={cn(kept && '@max-[768px]:hidden')}
        />
      )}
      <div
        id={id}
        data-trace-column="span"
        inert={!open}
        aria-hidden={!open || undefined}
        style={style}
        // The collapse ended, or never will (its transition was cancelled): the closed span can go.
        onTransitionEnd={releaseClosedSpan}
        onTransitionCancel={releaseClosedSpan}
        className={cn(
          // Shrinks past the room the main column leaves it (`min-w-96` there).
          'flex min-h-0 overflow-hidden',
          // The drawer's own width transition (`drawer.css`), so the two move as one.
          'transition-[width,visibility] duration-300 ease-[ease-in-out] motion-reduce:transition-none',
          'peer-data-[separator=active]/separator:transition-none',
          open ? 'w-(--trace-span-width)' : 'w-0',
          kept && '@max-[768px]:invisible @max-[768px]:w-0',
        )}
      >
        <TracePanelContext.Provider value={shownPanel}>
          <div
            ref={scrollToMatchRef}
            data-highlight
            className={cn(
              // Laid out at the width the column ends at, so the column's edge uncovers or covers it without reflowing it.
              'flex h-full min-h-0 w-[min(var(--trace-span-width),calc(100cqw_-_384px))] shrink-0 flex-col',
              'border-l border-surface-rim transition-opacity duration-300 ease-[ease-in-out] motion-reduce:transition-none',
              !open && 'opacity-0',
              kept && '@max-[768px]:opacity-0',
            )}
          >
            {children}
          </div>
        </TracePanelContext.Provider>
      </div>
    </>
  );
}
