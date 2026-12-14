import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { TraceScores } from './trace-scores';

/** The open trace's scores, for `StudioTraceSide`'s `scores` view. Opening one is the host's call. */
export function OpenTraceScores({ onScoreSelect }: { onScoreSelect: (scoreId: string) => void }) {
  const { traceId } = useTracePanel();
  return <TraceScores traceId={traceId} onScoreSelect={onScoreSelect} />;
}
