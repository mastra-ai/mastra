import { createContext, useContext } from 'react';

import type { LightSpanRecord, SpanTab } from '../../types';

/** A span of the panel: the light record, plus the signal that started it when one did. */
export type TracePanelSpan = LightSpanRecord & { signalLabel?: string };

/** Which of the two span layouts the main column shows. */
export type TraceSpanView = 'tree' | 'timeline';

/** What the main column shows: the spans (in their `TraceSpanView` layout) or the trace's messages. */
export type TraceMainView = 'spans' | 'messages';

export interface TracePanelContextValue {
  traceId: string;
  /** The spans the root was given, in whatever order the host loaded them. */
  spans: TracePanelSpan[] | undefined;
  /** Span treated as the displayed root (a branch anchor), when the host gave one. */
  anchorSpanId?: string;
  /** The displayed root: the anchor, else the span without a parent. */
  rootSpan?: TracePanelSpan;
  /** Root entity type; the resizable columns remember their widths per value. */
  layoutKey?: string;
  /** The span whose detail is open. */
  selectedSpanId?: string;
  /** `TracePanel.Body` keeps its span column open with no span selected. */
  keepSpan: boolean;
  /** Opens a span (or closes it with `undefined`) and tells the host. */
  selectSpan: (spanId: string | undefined) => void;
  /** The span the reader just closed: `TracePanel.Body`'s span column keeps drawing it while it collapses. */
  closedSpanId?: string;
  /** Lets the closed span go, once the span column has collapsed. */
  clearClosedSpan: () => void;
  /** The span search query; it also highlights matches across the columns. */
  query: string;
  setQuery: (query: string) => void;
  spanView: TraceSpanView;
  setSpanView: (view: TraceSpanView) => void;
  /** The open span's tab, when the host holds it. */
  spanTab?: SpanTab;
  onSpanTabChange?: (tab: SpanTab) => void;
  /** The main column's view picked by the reader or the host. */
  mainView: TraceMainView;
  setMainView: (view: TraceMainView) => void;
  /** The scoring dialog is open (`TracePanel.ScoreButton` opens it, `TracePanel.ScoreDialog` shows it). */
  isScoring: boolean;
  setScoring: (open: boolean) => void;
  /** The `TracePanel.Scores` popover is open; it opens again once a scorer started. */
  isScoresOpen: boolean;
  setScoresOpen: (open: boolean) => void;
  onClose: () => void;
}

export const TracePanelContext = createContext<TracePanelContextValue | null>(null);

export function useTracePanel(): TracePanelContextValue {
  const context = useContext(TracePanelContext);
  if (!context) throw new Error('TracePanel parts must be rendered inside <TracePanel>.');
  return context;
}
