import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useThreadSpanDetail } from '../hooks/use-thread-span-detail';
import { LiveSpanInput, LiveSpanOutput } from './live-parts';
import { ThreadSpanDetailState } from './thread-span-detail-state';

/** The span the reader opened: its record, with the tool registry and live tool cards in its tabs. */
export function ThreadSpanDetail() {
  const { data } = useThreadSpanDetail();
  return (
    <ThreadTrace.SpanDetail
      span={data?.span}
      // Stands in for the tabs until the record lands: it reads the same request and picks its state.
      fallback={<ThreadSpanDetailState />}
      // Each tab loads what it draws when it opens: the tool registry, the turn's spans, the live tool cards.
      input={<LiveSpanInput />}
      output={<LiveSpanOutput />}
    />
  );
}
