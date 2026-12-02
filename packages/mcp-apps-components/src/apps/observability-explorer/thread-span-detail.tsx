import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { ThreadSpanDetailState } from './thread-span-detail-state';
import { useThreadSpanDetail } from './use-thread-span-detail';

/** The span the reader opened, through `get_span`. */
export function ThreadSpanDetail() {
  const { data } = useThreadSpanDetail();
  // Until the record lands, its state stands in for the tabs; it reads the same request.
  return <ThreadTrace.SpanDetail span={data?.span} fallback={<ThreadSpanDetailState />} />;
}
