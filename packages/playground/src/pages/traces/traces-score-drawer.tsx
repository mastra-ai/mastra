import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { TracesExplorer, useTracesSelection } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useTraceScore, useTraceSpanScores } from '@mastra/react/hooks/scores';
import { useNavigate } from 'react-router';
import { StudioScoreAsItemDialog } from '@/domains/scores/components/studio-score-as-item-dialog';
import { paths } from '@/lib/app-routing';

/**
 * The selected score, in its own drawer. The selection names it by id, so it loads by id: the Scores views list
 * ten scores a page, and the one picked may sit on a later page than the first. A server without the
 * `traceScoreById` capability predates that read, so there it is found in the root span's first page, as before.
 */
export function TracesScoreDrawer() {
  const navigate = useNavigate();
  const { traceId, scoreId } = useTracesSelection().selection;
  const { rootSpan } = useTracePanel();
  // A failed capabilities request is not asked again here: that would reset it to loading under the traces page.
  const capabilities = useObservabilityCapabilities({ queryOptions: { retryOnMount: false } });
  const byId = capabilities.data?.capabilities.traceScoreById ?? false;
  const known = !capabilities.isLoading;
  const score = useTraceScore({
    traceId,
    scoreId,
    queryOptions: { enabled: known && byId && !!traceId && !!scoreId },
  });
  const rootSpanScores = useTraceSpanScores({
    traceId,
    spanId: rootSpan?.spanId,
    queryOptions: { enabled: known && !byId && !!traceId && !!rootSpan },
  });
  const scores = byId ? (score.data?.score ? [score.data.score] : undefined) : rootSpanScores.data?.scores;
  return (
    <TracesExplorer.ScoreDrawer
      scores={scores}
      onOpenTrace={(id, spanId) => navigate(paths.traceLink(id, spanId))}
      renderDatasetDialog={dialog => <StudioScoreAsItemDialog {...dialog} />}
    />
  );
}
