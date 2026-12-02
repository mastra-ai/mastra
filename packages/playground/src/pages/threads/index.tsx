import {
  ObservabilityCapabilityGate,
  ObservabilityCapabilityGateSkeleton,
} from '@mastra/playground-ui/domains/observability/components/observability-capability-gate';
import {
  readThreadSelection,
  withThreadSelection,
} from '@mastra/playground-ui/domains/observability/observability-selection-params';
import { ThreadsExplorerBody } from '@mastra/playground-ui/domains/threads/components/threads-explorer-body';
import {
  useFeedbackAvailable,
  useThreadQueryAvailable,
  useTraceQueryAvailable,
} from '@mastra/react/hooks/capabilities';
import { useNavigate, useSearchParams } from 'react-router';
import { TraceThreadPanel } from '@/domains/traces/components/trace-thread-panel';
import { traceScoreLink } from '@/lib/app-routing';

export default function ThreadsPage() {
  const { enabled, isLoading } = useThreadQueryAvailable();
  const withQueryTrace = useTraceQueryAvailable().enabled;
  const withFeedback = useFeedbackAvailable().enabled;
  const navigate = useNavigate();
  // The open thread, time range, filters and sort live in the URL, so they survive a reload and can be shared.
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedThreadId = readThreadSelection(searchParams);
  const selectThread = (threadId: string | undefined) =>
    setSearchParams(current => withThreadSelection(current, threadId), { replace: true });

  if (isLoading) return <ObservabilityCapabilityGateSkeleton heading="Threads" />;

  return (
    <ObservabilityCapabilityGate
      enabled={enabled}
      heading="Threads"
      title="Query threads capability not activated"
      description="Your observability storage does not support thread row queries. Switch to a store that declares the thread-query-rows capability to list threads."
    >
      <ThreadsExplorerBody
        urlState={{ searchParams, setSearchParams }}
        selectedThreadId={selectedThreadId}
        onSelectedThreadChange={selectThread}
      />
      <TraceThreadPanel
        open={!!selectedThreadId}
        threadId={selectedThreadId ?? ''}
        depth={1}
        closeLabel="Close"
        withQueryTrace={withQueryTrace}
        withFeedback={withFeedback}
        onOpenScore={(traceId, scoreId) => navigate(traceScoreLink(traceId, scoreId))}
        onClose={() => selectThread(undefined)}
      />
    </ObservabilityCapabilityGate>
  );
}
