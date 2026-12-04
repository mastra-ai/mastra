import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useFullTrace } from '../hooks/use-full-trace';

/** The span tree, labelled with the signals that started the spans; its skeleton until the trace lands. */
export function StudioTraceSpans() {
  const { data, isLoading, error } = useFullTrace();
  if (isLoading) return <TracePanel.SpansSkeleton />;
  if (error) return <TracePanel.SpansError sessionExpired={<SessionExpired />} error={error} />;
  return <TracePanel.Spans traceSpans={data?.spans} />;
}
