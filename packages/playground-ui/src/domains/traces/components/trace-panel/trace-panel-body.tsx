import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { Group, Panel, useGroupRef } from 'react-resizable-panels';
import type { Layout } from 'react-resizable-panels';

import { useTracePanel } from './trace-panel-context';
import { useScrollToFirstHighlight } from '@/hooks/use-scroll-to-first-highlight';
import { useTextHighlight } from '@/hooks/use-text-highlight';
import { PanelSeparator } from '@/lib/resize/separator';

// Minimum column widths in pixels. 384px is the timeline grid's own minimum (two 12rem columns).
const MAIN_MIN = 384;
const SPAN_MIN = 384;

/**
 * The body's rendered width: `undefined` until it is measured, `null` where nothing lays out (as in
 * jsdom). Measured in a layout effect, so the first paint already uses it.
 */
function useElementWidth() {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState<number | null>();
  useLayoutEffect(() => {
    if (!element) return;
    if (!('ResizeObserver' in globalThis)) return setWidth(null);
    const measure = () => setWidth(element.clientWidth || null);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return { ref: setElement, width };
}

/**
 * Holds the columns at the width the body ends at while the drawer resizes around them, as it does when
 * the span column comes or goes (`trigger`). The drawer takes its new width at once and only animates its
 * box (`DataPanel`), so here, before that animation starts, the body measures its final width. The columns
 * are held there, clipped by the body, until the drawer gets there: the main column keeps its width and
 * the span column comes into view as the drawer grows, instead of the main column stretching with it.
 */
function useHoldColumnsWhileResizing(
  body: RefObject<HTMLElement | null>,
  columns: RefObject<HTMLElement | null>,
  trigger: unknown,
) {
  useLayoutEffect(() => {
    const bodyElement = body.current;
    const columnsElement = columns.current;
    if (!bodyElement || !columnsElement || !('ResizeObserver' in globalThis)) return;
    // Fractional and untransformed (a drawer stacked under another is scaled down), unlike `clientWidth`
    // or `getBoundingClientRect`: a rounded width would nudge the columns by a pixel on release.
    const target = parseFloat(getComputedStyle(bodyElement).width);
    if (!target) return;
    const hold = (width: string) => {
      columnsElement.style.minWidth = width;
      columnsElement.style.maxWidth = width;
    };
    // Released once the body gets there, or as soon as it heads away (the resize was cut short). Where the
    // drawer does not resize, the first observation already finds the body there.
    let distance = Infinity;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.abs((entry?.borderBoxSize[0]?.inlineSize ?? target) - target);
      if (next >= 0.5 && next <= distance) {
        distance = next;
        return;
      }
      observer.disconnect();
      hold('');
    });
    hold(`${target}px`);
    observer.observe(bodyElement);
    return () => {
      observer.disconnect();
      hold('');
    };
  }, [body, columns, trigger]);
}

/** The span column's width in pixels, persisted per trace entity type. */
type TraceColumnWidths = { span?: number };

const pixelWidth = (value: unknown) => (typeof value === 'number' && value > 0 ? value : undefined);

// localStorage access throws when storage is blocked (privacy modes, sandboxed iframes) and stored
// values may be corrupted; fall back to the default widths instead of crashing the panel.
function readColumnWidths(key: string): TraceColumnWidths {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!stored || typeof stored !== 'object') return {};
    return { span: pixelWidth('span' in stored ? stored.span : undefined) };
  } catch {
    return {};
  }
}

function writeColumnWidths(key: string, widths: TraceColumnWidths) {
  try {
    localStorage.setItem(key, JSON.stringify(widths));
  } catch {
    // Persisting is best-effort.
  }
}

export interface TracePanelBodyProps {
  /** The column on the left, typically a `TracePanel.Main`; it takes the room the span column leaves. */
  main: ReactNode;
  /**
   * The resizable column on the right, shown while a span is open; typically a `TracePanel.SpanDetail`.
   * With the root's `keepSpan` it also shows with no span open, but only while the body is wide enough
   * for every column at its minimum width; narrower, it stays hidden so the main column keeps its room.
   */
  span?: ReactNode;
}

/**
 * Lays its slots out side by side: main, span. The span column is resizable (down to a minimum width) and
 * keeps its pixel width when the drawer resizes, remembered per trace entity type; the main column takes
 * the rest. While the drawer resizes as the span column opens or closes, the columns keep the widths they
 * end at, so the span column comes into view rather than the main column stretching. Search matches are
 * highlighted across every column while a query is active, and the first match in the span column is
 * brought into view when it opens.
 */
export function TracePanelBody({ main, span }: TracePanelBodyProps) {
  const { query, layoutKey, selectedSpanId, keepSpan } = useTracePanel();
  // A single hook call on the common ancestor covers both the span tree and the span detail, so span
  // names and payload values highlight together.
  const { ref: highlightRef } = useTextHighlight<HTMLDivElement>(query);
  // Scoped to the span column only: a match deep in a large payload sits below the fold, and the
  // span tree must never be scrolled by this.
  const { ref: scrollToMatchRef } = useScrollToFirstHighlight<HTMLDivElement>(query, selectedSpanId);
  // A kept span column only shows while the drawer fits it beside the others at their minimum widths;
  // otherwise it would squeeze the main column below what the timeline needs. An open span always shows.
  const { ref: measureRef, width } = useElementWidth();
  // Unmeasured, it stays unmounted rather than mounting and dropping on a narrow body; where nothing
  // can be measured it shows.
  const fitsKeptSpan = width !== undefined && (width === null || width >= MAIN_MIN + SPAN_MIN);
  const showSpan = !!span && (!!selectedSpanId || (keepSpan && fitsKeptSpan));

  // The span column is sized in pixels: it keeps its width when the drawer resizes (it widens when a
  // span opens) and when the column comes and goes; only the main column absorbs the change. The
  // library lays panels out in percentages, so the pixel widths are owned here.
  const groupRef = useGroupRef();
  const columnsRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // The drawer widens as the span column opens (and narrows as it closes).
  useHoldColumnsWhileResizing(bodyRef, columnsRef, showSpan);
  const storageKey = layoutKey ? `mastra:trace-panel-widths:${layoutKey}` : undefined;
  const widths = useRef<{ key?: string; value: TraceColumnWidths }>({ value: {} });
  if (widths.current.key !== storageKey) {
    widths.current = { key: storageKey, value: storageKey ? readColumnWidths(storageKey) : {} };
  }
  const spanWidth = () => widths.current.value.span ?? 480;

  const panelElements = () =>
    Array.from(columnsRef.current?.querySelectorAll<HTMLElement>(':scope > [data-panel]') ?? []);

  // Only a resize the user makes is remembered: layout changes from the drawer resizing or a
  // column mounting are derived from the stored widths and must not drift them.
  const userResizing = useRef(false);
  const markUserResize = (event: { target: EventTarget }) => {
    if (event.target instanceof Element && event.target.closest('[data-separator]')) userResizing.current = true;
  };
  const persistWidths = (layout: Layout) => {
    if (!userResizing.current) return;
    userResizing.current = false;
    const width = (id: string) =>
      id in layout
        ? pixelWidth(Math.round(panelElements().find(panel => panel.id === id)?.offsetWidth ?? 0))
        : undefined;
    widths.current.value = { span: width('trace-span') ?? widths.current.value.span };
    if (storageKey) writeColumnWidths(storageKey, widths.current.value);
  };

  // The library re-lays panels out on its own — when the drawer resizes, when a column mounts or
  // unmounts — so every layout it reports is brought back to the pixel widths, unless the user is
  // dragging a separator. The layout it settles on after clamping to min sizes is left alone,
  // including the one it reports from inside our own setLayout: when the columns can't fit, rounding
  // makes each clamped layout differ from the last, and answering it would re-lay out forever.
  const settledLayout = useRef<Layout | undefined>(undefined);
  const applyingLayout = useRef(false);
  const holdPixelWidths = (layout: Layout) => {
    if (userResizing.current || applyingLayout.current) return;
    const group = groupRef.current;
    const ids = Object.keys(layout);
    // The library sizes panels against their summed width, separators excluded.
    const total = panelElements()
      .filter(panel => ids.includes(panel.id))
      .reduce((sum, panel) => sum + panel.offsetWidth, 0);
    if (!group || total === 0 || !ids.includes('trace-main')) return;
    const span = ids.includes('trace-span') ? (spanWidth() / total) * 100 : 0;
    const target: Layout = { 'trace-main': 100 - span };
    if (span) target['trace-span'] = span;
    const tolerance = (0.5 / total) * 100;
    const matches = (a: Layout, b?: Layout) =>
      !!b && ids.every(id => Math.abs((a[id] ?? 0) - (b[id] ?? Infinity)) < tolerance);
    if (matches(layout, target) || matches(layout, settledLayout.current)) return;
    queueMicrotask(() => {
      // A column may have mounted or unmounted since (the kept span column drops as the drawer narrows);
      // the library throws on a layout for other panels, and the new set reports its own layout.
      const mounted = panelElements().map(panel => panel.id);
      if (mounted.length !== ids.length || !ids.every(id => mounted.includes(id))) return;
      applyingLayout.current = true;
      try {
        settledLayout.current = group.setLayout(target);
      } finally {
        applyingLayout.current = false;
      }
    });
  };

  return (
    <div
      ref={element => {
        bodyRef.current = element;
        highlightRef(element);
        measureRef(element);
      }}
      data-trace-columns
      // Clips the columns while they are held wider than the drawer, as it grows to fit the span column.
      // `clip`, not `hidden`: focusing a row would scroll a hidden-overflow body and shift the columns.
      className="flex min-h-0 flex-1 overflow-clip"
      onPointerDownCapture={markUserResize}
      onKeyDownCapture={markUserResize}
    >
      {/* Plain Group, not PanelGroup: its flex-grow transition would lag behind the drawer
            resizing and make the pixel-sized columns visibly stretch. */}
      <Group
        // Default sizes are only read on mount: remount once the entity type is known.
        key={layoutKey ?? 'unknown'}
        groupRef={groupRef}
        elementRef={columnsRef}
        orientation="horizontal"
        className="min-h-0 flex-1"
        onLayoutChange={holdPixelWidths}
        onLayoutChanged={persistWidths}
      >
        {/* The timeline grid's own minimum, so its end never clips. */}
        <Panel id="trace-main" minSize={MAIN_MIN} className="flex min-h-0 min-w-0 flex-col">
          {main}
        </Panel>
        {showSpan && (
          <>
            <PanelSeparator variant="pill" />
            <Panel
              id="trace-span"
              minSize={SPAN_MIN}
              maxSize="50%"
              defaultSize={spanWidth()}
              groupResizeBehavior="preserve-pixel-size"
            >
              <div
                ref={scrollToMatchRef}
                data-highlight
                className="flex h-full min-h-0 animate-in flex-col border-l border-surface-rim duration-300 fade-in-0"
              >
                {span}
              </div>
            </Panel>
          </>
        )}
      </Group>
    </div>
  );
}
