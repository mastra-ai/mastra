import { SpanDataPanel } from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useThreadSpanDetail } from '../hooks/use-thread-span-detail';
import { LiveSpanInput, LiveSpanOutput } from './live-parts';
import { ThreadSpanDetailState } from './thread-span-detail-state';

/** The span the reader opened: its record, with the tool registry and live tool cards in its tabs. */
export function ThreadSpanDetail() {
  const { data } = useThreadSpanDetail();
  return (
    // Until the record lands, its state stands in for the tabs: it reads the same request and picks its state.
    <ThreadTrace.SpanDetail span={data?.span} fallback={<ThreadSpanDetailState />}>
      <SpanDataPanel.Tab value="details">
        <SpanDataPanel.Details />
      </SpanDataPanel.Tab>
      {/* Each tab loads what it draws when it opens: the tool registry, the turn's spans, the live tool cards. */}
      <SpanDataPanel.Tab value="input">
        <LiveSpanInput />
      </SpanDataPanel.Tab>
      <SpanDataPanel.Tab value="output">
        <LiveSpanOutput />
      </SpanDataPanel.Tab>
    </ThreadTrace.SpanDetail>
  );
}
