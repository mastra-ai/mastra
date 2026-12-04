import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useFullTrace } from '@/domains/traces/hooks/use-full-trace';

/** The open trace's spans, labelled with the signals that started them; their skeleton until the trace lands. */
export function TracesPanelSpans() {
  const { data, isLoading, error } = useFullTrace();
  if (isLoading) return <TracePanel.SpansSkeleton />;
  if (error) return <TracePanel.SpansError sessionExpired={<SessionExpired />} error={error} />;
  return <TracesExplorer.Spans traceSpans={data?.spans} />;
}
