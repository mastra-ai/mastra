import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { TraceScores } from './trace-scores';

/** The open trace's scores, for the Scores popover. Opening one is the host's call. */
export function OpenTraceScores({ onScoreSelect }: { onScoreSelect: (scoreId: string) => void }) {
  const { traceId, rootSpan } = useTracePanel();
  return <TraceScores traceId={traceId} rootSpanId={rootSpan?.spanId} onScoreSelect={onScoreSelect} />;
}
