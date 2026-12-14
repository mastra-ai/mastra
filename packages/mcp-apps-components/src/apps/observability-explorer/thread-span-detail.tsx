import { SpanDataPanel } from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { ThreadSpanDetailState } from './thread-span-detail-state';
import { TurnSpanOutput } from './turn-span-output';
import { useThreadSpanDetail } from './use-thread-span-detail';

/** The span the reader opened, through `get_span`. */
export function ThreadSpanDetail() {
  const { data } = useThreadSpanDetail();
  return (
    // Until the record lands, its state stands in for the tabs; it reads the same request.
    <ThreadTrace.SpanDetail span={data?.span} fallback={<ThreadSpanDetailState />}>
      <SpanDataPanel.Tab value="details">
        <SpanDataPanel.Details />
      </SpanDataPanel.Tab>
      <SpanDataPanel.Tab value="input">
        <SpanDataPanel.Input />
      </SpanDataPanel.Tab>
      <SpanDataPanel.Tab value="output">
        <TurnSpanOutput />
      </SpanDataPanel.Tab>
    </ThreadTrace.SpanDetail>
  );
}
