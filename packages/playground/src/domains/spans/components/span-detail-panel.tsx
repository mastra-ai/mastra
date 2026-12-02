import type { SpanSelection } from '@mastra/playground-ui/domains/spans/span-selection';
import { SpanDataPanelView } from '@mastra/playground-ui/domains/traces/components/span-data-panel-view';
import { useStudioTraceNavigation } from '@mastra/playground-ui/domains/traces/hooks/use-studio-trace-navigation';
import { useSpanDetail } from '@mastra/react/hooks/traces';
import { SpanDetailPanelState } from './span-detail-panel-state';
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
  const { data } = useSpanDetail({ traceId: selection.traceId, spanId: selection.spanId });
  const navigation = useStudioTraceNavigation();

  const index = spans.findIndex(span => span.traceId === selection.traceId && span.spanId === selection.spanId);
  const previous = index > 0 ? spans[index - 1] : undefined;
  const next = index >= 0 && index < spans.length - 1 ? spans[index + 1] : undefined;

  return (
    <SpanDataPanelView
      traceId={selection.traceId}
      spanId={selection.spanId}
      span={data?.span}
      // Stands in for the tabs until the record lands: it reads the same request and picks its state.
      fallback={<SpanDetailPanelState selection={selection} />}
      // Each tab loads what it draws when it opens: the tool registry, the trace's spans, the live tool cards.
      input={<LiveSpanInput />}
      output={<LiveSpanOutput />}
      navigation={navigation}
      onPrevious={previous ? () => onSelect(previous) : undefined}
      onNext={next ? () => onSelect(next) : undefined}
      onClose={onClose}
      onShowTrace={onShowTrace}
    />
  );
}
