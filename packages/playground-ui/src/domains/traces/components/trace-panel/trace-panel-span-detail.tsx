import { SpanDataPanel } from '../span-data-panel';
import type { SpanDataPanelProps } from '../span-data-panel';
import { useTracePanel } from './trace-panel-context';

export type TracePanelSpanDetailProps = Pick<SpanDataPanelProps, 'span' | 'fallback' | 'className' | 'children'>;

/**
 * The open span: a `SpanDataPanel` on the panel's selected span, with its name and a close button that
 * clears the selection. Put its tabs inside it (`SpanDataPanel.Tab`). It draws the record it is given
 * (`getSpan`) and opens on the panel's `spanTab` when the host holds it.
 *
 * @example
 * <TracePanel.SpanDetail span={record} fallback={<SpanRecordState />}>
 *   <SpanDataPanel.Tab value="details">
 *     <SpanDataPanel.Details />
 *   </SpanDataPanel.Tab>
 *   <SpanDataPanel.Tab value="output">
 *     <SpanDataPanel.Output traceSpans={trace.spans} />
 *   </SpanDataPanel.Tab>
 * </TracePanel.SpanDetail>
 */
export function TracePanelSpanDetail({ span, fallback, className, children }: TracePanelSpanDetailProps) {
  const { traceId, selectedSpanId, selectSpan, spanTab, onSpanTabChange } = useTracePanel();
  if (!selectedSpanId) return null;
  return (
    <SpanDataPanel
      traceId={traceId}
      spanId={selectedSpanId}
      span={span}
      fallback={fallback}
      className={className}
      activeTab={spanTab}
      onTabChange={onSpanTabChange}
      header={
        <SpanDataPanel.Header
          identity={<SpanDataPanel.Identity />}
          actions={<SpanDataPanel.CloseButton onClose={() => selectSpan(undefined)} />}
        />
      }
    >
      {children}
    </SpanDataPanel>
  );
}
