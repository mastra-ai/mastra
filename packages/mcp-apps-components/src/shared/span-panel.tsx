import { DataPanel } from '@mastra/playground-ui/components/DataPanel';
import { SpanDataPanel } from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import type { App } from '@modelcontextprotocol/ext-apps';
import { IN_CARD } from './in-card';
import { SpanPanelState } from './span-panel-state';
import { useMcpSpan } from './use-mcp-span';

/** The span the user picked, through `get_span`, in the app's card. */
export function SpanPanel({
  app,
  traceId,
  spanId,
  deliveryId,
  onClose,
}: {
  app: App;
  traceId: string;
  spanId: string;
  /** The trace's delivery: the span reloads when it changes. */
  deliveryId: number;
  onClose: () => void;
}) {
  const { data, isError } = useMcpSpan(app, traceId, spanId, deliveryId);
  // A failed reload shows its error rather than the record it could not refresh.
  const span = isError ? undefined : data;
  return (
    <DataPanel variant="inline" title={`Span ${spanId}`} className={IN_CARD}>
      <SpanDataPanel
        traceId={traceId}
        spanId={spanId}
        span={span}
        // Stands in for the tabs until the record lands: it reads the same request and picks its state.
        fallback={<SpanPanelState app={app} traceId={traceId} spanId={spanId} deliveryId={deliveryId} />}
        header={
          <SpanDataPanel.Header
            identity={<SpanDataPanel.Identity />}
            actions={<SpanDataPanel.CloseButton onClose={onClose} />}
          />
        }
      >
        <SpanDataPanel.Tab value="details">
          <SpanDataPanel.Details />
        </SpanDataPanel.Tab>
        <SpanDataPanel.Tab value="input">
          <SpanDataPanel.Input />
        </SpanDataPanel.Tab>
        <SpanDataPanel.Tab value="output">
          <SpanDataPanel.Output />
        </SpanDataPanel.Tab>
      </SpanDataPanel>
    </DataPanel>
  );
}
