import { SpanDataPanel } from '../span-data-panel';
import type { SpanDataPanelProps } from '../span-data-panel';
import { useThreadTrace } from './thread-trace-context';

export type ThreadTraceSpanDetailProps = Pick<SpanDataPanelProps, 'span' | 'fallback' | 'className' | 'children'>;

/**
 * The open span: a `SpanDataPanel` on the thread's selected span, with its name and a close button that
 * clears the selection. Put its tabs inside it (`SpanDataPanel.Tab`); it draws the record it is given
 * (`getSpan`) for `useThreadTrace().selected`.
 */
export function ThreadTraceSpanDetail({ span, fallback, className, children }: ThreadTraceSpanDetailProps) {
  const { selected, selectSpan } = useThreadTrace();
  if (!selected) return null;
  return (
    <SpanDataPanel
      // Keyed by trace only: stepping between spans of a trace keeps the panel's tab and view.
      key={selected.traceId}
      traceId={selected.traceId}
      spanId={selected.spanId}
      span={span}
      fallback={fallback}
      className={className}
      header={
        <SpanDataPanel.Header
          identity={<SpanDataPanel.Identity />}
          actions={<SpanDataPanel.CloseButton onClose={() => selectSpan(selected.traceId, undefined)} />}
        />
      }
    >
      {children}
    </SpanDataPanel>
  );
}
