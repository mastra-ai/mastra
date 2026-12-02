import type { SpanSelection } from '@mastra/playground-ui/domains/spans/span-selection';
import {
  SpanDataPanelError,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { SpanDataPanelView } from '@mastra/playground-ui/domains/traces/components/span-data-panel-view';
import { useStudioTraceNavigation } from '@mastra/playground-ui/domains/traces/hooks/use-studio-trace-navigation';
import { is404NotFoundError } from '@mastra/react/hooks/query';
import { useSpanDetail } from '@mastra/react/hooks/traces';
import { LiveSpanInput, LiveSpanOutput } from '@/domains/traces/components/live-parts';

export type { SpanSelection };

export interface SpanDetailPanelProps {
  selection: SpanSelection;
  /** Loaded spans, in list order, for the previous/next buttons. */
  spans: SpanSelection[];
  onSelect: (selection: SpanSelection) => void;
  onClose?: () => void;
  /** When provided, the panel offers a "Go to trace" button that calls it. */
  onShowTrace?: (selection: SpanSelection) => void;
}

/** The selected span's details, loaded through the Mastra client, with previous/next over `spans`. */
export function SpanDetailPanel({ selection, spans, onSelect, onClose, onShowTrace }: SpanDetailPanelProps) {
  const { data, isLoading, error } = useSpanDetail({ traceId: selection.traceId, spanId: selection.spanId });
  const navigation = useStudioTraceNavigation();

  const index = spans.findIndex(span => span.traceId === selection.traceId && span.spanId === selection.spanId);
  const previous = index > 0 ? spans[index - 1] : undefined;
  const next = index >= 0 && index < spans.length - 1 ? spans[index + 1] : undefined;

  // The panel's header (navigation, close, go to trace) stays the same in every branch, so it stays mounted.
  const frame = {
    traceId: selection.traceId,
    spanId: selection.spanId,
    navigation,
    onPrevious: previous ? () => onSelect(previous) : undefined,
    onNext: next ? () => onSelect(next) : undefined,
    onClose,
    onShowTrace,
  };

  if (isLoading) return <SpanDataPanelView {...frame} fallback={<SpanDataPanelSkeleton />} />;
  // A span the store doesn't know falls through to the panel's "Span not found".
  if (error && !is404NotFoundError(error)) {
    return <SpanDataPanelView {...frame} fallback={<SpanDataPanelError error={error} />} />;
  }
  return (
    <SpanDataPanelView
      {...frame}
      span={data?.span}
      // Each tab loads what it draws when it opens: the tool registry, the trace's spans, the live tool cards.
      input={<LiveSpanInput />}
      output={<LiveSpanOutput />}
    />
  );
}
