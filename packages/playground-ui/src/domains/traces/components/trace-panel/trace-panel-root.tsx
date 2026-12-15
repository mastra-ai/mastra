import { useState } from 'react';
import type { ReactNode } from 'react';

import type { SpanTab } from '../../types';
import type { TraceNavigation } from '../trace-navigation';
import { TraceNavigationScope } from '../trace-navigation-scope';
import { getTraceRootSpan } from '../trace-thread-context';
import { TracePanelContext } from './trace-panel-context';
import type { TraceMainView, TracePanelContextValue, TracePanelSpan, TraceSpanView } from './trace-panel-context';

export interface TracePanelRootProps {
  /** Keep the panel mounted and pass `undefined` to close it, so the drawer animates out. */
  traceId?: string;
  /**
   * The trace's spans (light records are enough), as the host loaded them; omitted while it loads them,
   * when it fills the slots that draw them with their skeletons (`TracePanel.MetaSkeleton`,
   * `TracePanel.MessagesSkeleton`, `TracePanel.SpansSkeleton`). The root stays mounted meanwhile, so the open
   * span, the search and the columns are kept.
   */
  spans?: TracePanelSpan[];
  /**
   * Span treated as the displayed root of the tree: required for a branch, whose anchor has a parent
   * outside `spans`. Omitted, the span without a parent is the root.
   */
  anchorSpanId?: string;
  /**
   * Root entity type when the host knows it before the spans load (e.g. from a listed row), so the
   * columns are sized from the start. `null` is a trace known to have no entity type.
   */
  entityType?: string | null;
  /**
   * Controlled open span, as the host holds it (e.g. in the URL), `null` for none; the root keeps its own
   * when omitted. The panel never drops it on its own: a span the spans do not hold (yet) stays open, and
   * the span detail says whether it exists.
   */
  selectedSpanId?: string | null;
  /**
   * Keep `TracePanel.Body`'s span column open with no span selected, for a `span` slot that has something
   * of its own to show then (e.g. the host's own view beside the span's details). Size the drawer as
   * for an open span: the body then needs room for both the main and span columns. Where the body is too
   * narrow to fit the kept column at its minimum width beside the others, it stays closed until a span opens.
   */
  keepSpan?: boolean;
  /** Reports the span to open, or `undefined` to close it; a host that controls `selectedSpanId` passes it back. */
  onSpanSelect?: (spanId: string | undefined) => void;
  /** Controlled span search query; the root keeps its own when omitted. */
  searchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
  /** Controlled span layout (tree or timeline); starts on the tree when omitted. */
  spanView?: TraceSpanView;
  onSpanViewChange?: (view: TraceSpanView) => void;
  /** Controlled tab of the open span (`TracePanel.SpanDetail`); the span detail keeps its own when omitted. */
  spanTab?: SpanTab;
  onSpanTabChange?: (tab: SpanTab) => void;
  /**
   * Controlled main column view; starts on the spans when omitted. `TracePanel.Main` falls back to the spans
   * when it offers no messages.
   */
  mainView?: TraceMainView;
  onMainViewChange?: (view: TraceMainView) => void;
  /** Closes the panel (`TracePanel.CloseButton`, Escape or the backdrop of `TracePanel.Frame`). */
  onClose: () => void;
  /**
   * Where the panel opens things (the entity, the trace page, tools, delegated agents and workflows,
   * workspaces, Knowledge pages): the host's callbacks. A part with no callback shows as text.
   */
  navigation?: TraceNavigation;
  /** Typically a `TracePanel.Frame`. */
  children?: ReactNode;
}

// With reduced motion the span column collapses at once: there is nothing to fade out, so no closed span is kept.
const prefersReducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A host that passes `selectedSpanId` (`null` for none) holds the open span; otherwise the root's own one is open. */
function resolveSelectedSpanId(controlled: string | null | undefined, own: string | undefined): string | undefined {
  if (controlled === undefined) return own;
  if (controlled === null) return undefined;
  return controlled;
}

/**
 * The state the parts of a trace panel share: the trace and its spans, the open span, the search, the
 * span layout, the main column's view and the scoring dialog. It renders no markup of its own (`TracePanel.Frame`
 * draws the drawer) and never fetches: each part draws the records the host hands it, so the panel is
 * composed the same way whatever loads the data.
 */
export function TracePanelRoot({
  traceId,
  spans,
  anchorSpanId,
  entityType,
  selectedSpanId,
  keepSpan = false,
  onSpanSelect,
  searchQuery,
  onSearchQueryChange,
  spanView: controlledSpanView,
  onSpanViewChange,
  spanTab,
  onSpanTabChange,
  mainView: controlledMainView,
  onMainViewChange,
  onClose,
  navigation,
  children,
}: TracePanelRootProps) {
  const [ownSelectedSpanId, setOwnSelectedSpanId] = useState<string>();
  const [ownQuery, setOwnQuery] = useState('');
  const [ownSpanView, setOwnSpanView] = useState<TraceSpanView>('tree');
  const [ownMainView, setOwnMainView] = useState<TraceMainView>('spans');
  const [isScoring, setScoring] = useState(false);
  const [isScoresOpen, setScoresOpen] = useState(false);
  // The span the reader just closed, and on which trace: another trace never shows it.
  const [closedSpan, setClosedSpan] = useState<{ traceId?: string; spanId: string }>();

  const rootSpan = getTraceRootSpan(spans, anchorSpanId);
  const layoutKey = rootSpan ? (rootSpan.entityType ?? 'unknown') : entityType === null ? 'unknown' : entityType;
  const resolvedSpanId = resolveSelectedSpanId(selectedSpanId, ownSelectedSpanId);

  const value: TracePanelContextValue = {
    traceId: traceId ?? '',
    spans,
    anchorSpanId,
    rootSpan,
    layoutKey,
    selectedSpanId: resolvedSpanId,
    keepSpan,
    selectSpan: spanId => {
      const fadesOut = !spanId && !!resolvedSpanId && !prefersReducedMotion();
      setClosedSpan(fadesOut && resolvedSpanId ? { traceId, spanId: resolvedSpanId } : undefined);
      setOwnSelectedSpanId(spanId);
      onSpanSelect?.(spanId);
    },
    closedSpanId: closedSpan && closedSpan.traceId === traceId ? closedSpan.spanId : undefined,
    clearClosedSpan: () => setClosedSpan(undefined),
    query: searchQuery ?? ownQuery,
    setQuery: query => {
      setOwnQuery(query);
      onSearchQueryChange?.(query);
    },
    spanView: controlledSpanView ?? ownSpanView,
    setSpanView: view => {
      setOwnSpanView(view);
      onSpanViewChange?.(view);
    },
    spanTab,
    onSpanTabChange,
    mainView: controlledMainView ?? ownMainView,
    setMainView: view => {
      setOwnMainView(view);
      onMainViewChange?.(view);
    },
    isScoring,
    setScoring,
    isScoresOpen,
    setScoresOpen,
    onClose,
  };

  return (
    <TracePanelContext.Provider value={value}>
      <TraceNavigationScope navigation={navigation}>{children}</TraceNavigationScope>
    </TracePanelContext.Provider>
  );
}
