import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { TracesExplorer, useTracesSelection } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useTraceScore } from '@mastra/react/hooks/scores';
import { useNavigate } from 'react-router';
import { StudioScoreAsItemDialog } from '@/domains/scores/components/studio-score-as-item-dialog';
import { useTraceScoresPage } from '@/domains/traces/hooks/use-trace-scores-page';
import { paths } from '@/lib/app-routing';

/**
 * The selected score, in its own drawer, loaded by id so a score from any page opens. A server without
 * `traceScoreById` predates that read, so there it is looked up on the first page of the trace's scores.
 */
export function TracesScoreDrawer() {
  const navigate = useNavigate();
  const { traceId, rootSpan } = useTracePanel();
  const { scoreId } = useTracesSelection().selection;
  // A failed capabilities request is not asked again here: that would reset it to loading under the traces page.
  const capabilities = useObservabilityCapabilities({ queryOptions: { retryOnMount: false } });
  const byId = capabilities.data?.capabilities.traceScoreById ?? false;
  const known = !capabilities.isLoading;
  const score = useTraceScore({
    traceId,
    scoreId,
    queryOptions: { enabled: known && byId && !!traceId && !!scoreId },
  });
  // The Scores button loads this same first page, so it adds no request.
  const firstPage = useTraceScoresPage({ traceId, rootSpanId: rootSpan?.spanId });
  const scores = byId ? (score.data?.score ? [score.data.score] : undefined) : firstPage.data?.scores;
  return (
    <TracesExplorer.ScoreDrawer
      scores={scores}
      onOpenTrace={(id, spanId) => navigate(paths.traceLink(id, spanId))}
      renderDatasetDialog={dialog => <StudioScoreAsItemDialog {...dialog} />}
    />
  );
}
