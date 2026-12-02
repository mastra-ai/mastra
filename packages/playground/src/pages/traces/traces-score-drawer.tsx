import { ScoreAsItemDialog } from '@mastra/playground-ui/domains/scores/components/score-as-item-dialog';
import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { TracesExplorer } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useTraceSpanScores } from '@mastra/react/hooks/scores';
import { useNavigate } from 'react-router';
import { paths } from '@/lib/app-routing';

/** The selected score of the root span, in its own drawer. */
export function TracesScoreDrawer() {
  const navigate = useNavigate();
  const { traceId, rootSpan } = useTracePanel();
  const { data } = useTraceSpanScores({
    traceId,
    spanId: rootSpan?.spanId,
    queryOptions: { enabled: !!traceId && !!rootSpan },
  });
  return (
    <TracesExplorer.ScoreDrawer
      scores={data?.scores}
      onOpenTrace={(id, spanId) => navigate(paths.traceLink(id, spanId))}
      renderDatasetDialog={dialog => <ScoreAsItemDialog {...dialog} />}
    />
  );
}
