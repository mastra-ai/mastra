import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { RootSpanScores } from './root-span-scores';

/** The open trace's root span scores, for `StudioTraceSide`'s `scores` view. Opening one is the host's call. */
export function OpenTraceScores({ onScoreSelect }: { onScoreSelect: (scoreId: string) => void }) {
  const { traceId, rootSpan } = useTracePanel();
  if (!rootSpan) return null;
  return <RootSpanScores traceId={traceId} spanId={rootSpan.spanId} onScoreSelect={onScoreSelect} />;
}
