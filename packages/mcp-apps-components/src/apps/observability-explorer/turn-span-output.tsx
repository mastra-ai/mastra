import { SpanDataPanel, useSpanDataPanel } from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { useTraceSpans } from '@mastra/react/hooks/traces';
import { renderRecordedToolCall } from '../../shared/recorded-tool-call';

/** The open span's Output tab: the turn's spans, already loaded for its row, give its tool calls their results. */
export function TurnSpanOutput() {
  const { traceId } = useSpanDataPanel();
  const { data: trace } = useTraceSpans({ traceId, passive: true, queryOptions: { enabled: !!traceId } });
  return <SpanDataPanel.Output traceSpans={trace?.spans} renderToolCall={renderRecordedToolCall} />;
}
